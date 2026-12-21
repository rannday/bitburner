//! Synchronous Bitburner Remote API over an accepted WebSocket connection.
use serde_json::{json, Value};
use std::{net::TcpStream, time::Duration};
use tungstenite::{Message, WebSocket};

/// Requests are serialized by requiring exclusive access to the client.
pub struct Client {
    socket: WebSocket<TcpStream>,
    next_id: u64,
}

impl Client {
    pub fn new(socket: WebSocket<TcpStream>) -> std::io::Result<Self> {
        socket
            .get_ref()
            .set_read_timeout(Some(Duration::from_secs(30)))?;
        socket
            .get_ref()
            .set_write_timeout(Some(Duration::from_secs(30)))?;
        Ok(Self { socket, next_id: 1 })
    }

    pub fn request(&mut self, method: &str, params: Value) -> Result<Value, String> {
        let id = self.next_id;
        self.next_id = self.next_id.wrapping_add(1).max(1);
        let request = json!({"jsonrpc":"2.0", "id":id, "method":method, "params":params});
        self.socket
            .send(Message::Text(request.to_string().into()))
            .map_err(|e| format!("send {method}: {e}"))?;
        loop {
            let message = self
                .socket
                .read()
                .map_err(|e| format!("receive {method}: {e}"))?;
            let bytes = match message {
                Message::Text(text) => text.as_bytes().to_vec(),
                Message::Binary(data) => data.to_vec(),
                Message::Ping(_) | Message::Pong(_) => continue,
                _ => return Err(format!("{method}: connection closed")),
            };
            let response: Value = serde_json::from_slice(&bytes)
                .map_err(|e| format!("parse {method} response: {e}"))?;
            if response.get("id").and_then(Value::as_u64) != Some(id) {
                return Err(format!("{method}: response id mismatch"));
            }
            if response.get("jsonrpc").and_then(Value::as_str) != Some("2.0") {
                return Err(format!("{method}: invalid jsonrpc version"));
            }
            let result = response.get("result").filter(|v| !v.is_null());
            let error = response.get("error").filter(|v| !v.is_null());
            return match (result, error) {
                (Some(result), None) => Ok(result.clone()),
                (None, Some(error)) => Err(format!("remote JSON-RPC error: {error}")),
                _ => Err(format!("{method}: invalid result and error")),
            };
        }
    }

    pub fn get_file_names(&mut self, server: &str) -> Result<Vec<String>, String> {
        serde_json::from_value(self.request("getFileNames", json!({"server":server}))?)
            .map_err(|e| e.to_string())
    }

    pub fn get_all_file_metadata(&mut self, server: &str) -> Result<Value, String> {
        self.request("getAllFileMetadata", json!({"server":server}))
    }

    pub fn push_file(&mut self, server: &str, filename: &str, content: &str) -> Result<(), String> {
        let result = self.request(
            "pushFile",
            json!({"server":server,"filename":filename,"content":content}),
        )?;
        if result.as_str() == Some("OK") {
            Ok(())
        } else {
            Err(format!("pushFile returned unexpected result {result}"))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{net::TcpListener, thread};

    fn exchange(response: Value) -> Result<Value, String> {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let worker = thread::spawn(move || {
            let mut ws = tungstenite::accept(listener.accept().unwrap().0).unwrap();
            let request: Value =
                serde_json::from_str(ws.read().unwrap().to_text().unwrap()).unwrap();
            assert_eq!(request["method"], "getFileNames");
            assert_eq!(request["params"]["server"], "home");
            ws.send(Message::Text(response.to_string().into())).unwrap();
        });
        let stream = TcpStream::connect(address).unwrap();
        let (ws, _) = tungstenite::client(format!("ws://{address}"), stream).unwrap();
        let result = Client::new(ws)
            .unwrap()
            .request("getFileNames", json!({"server":"home"}));
        worker.join().unwrap();
        result
    }

    #[test]
    fn exchanges_request_and_response() {
        assert_eq!(
            exchange(json!({"jsonrpc":"2.0","id":1,"result":["a.js"]})).unwrap(),
            json!(["a.js"])
        );
    }

    #[test]
    fn rejects_wrong_id() {
        assert!(exchange(json!({"jsonrpc":"2.0","id":2,"result":[]}))
            .unwrap_err()
            .contains("id mismatch"));
    }

    #[test]
    fn reports_remote_error() {
        assert!(
            exchange(json!({"jsonrpc":"2.0","id":1,"error":{"code":-1,"message":"failed"}}))
                .unwrap_err()
                .contains("failed")
        );
    }
}
