/** Browser WebSocket client for the tracker server, with explicit connect /
 * disconnect. No camera permission or dependency on Python from the browser. */
/** WebSocket client for connecting to the local tracking server with explicit lifecycle callbacks. */
export class LiveSocket{
  /**
   * Creates a WebSocket client wrapper without opening a connection.
   * @param handlers Callback object `{ onMessage, onStatus }`.
   * @param Socket WebSocket constructor override (defaults to `globalThis.WebSocket`).
   */
  constructor({onMessage,onStatus},Socket=globalThis.WebSocket){
    this.onMessage=onMessage;this.onStatus=onStatus;this.Socket=Socket;this.socket=null;
  }
  /**
   * Opens a connection to a `ws://` or `wss://` endpoint, closing any prior socket first.
   * @param url WebSocket endpoint URL.
   * @throws {Error} When `url` is invalid or does not use the `ws:` or `wss:` protocol.
   */
  connect(url){
    const u=new URL(url);
    if(!['ws:','wss:'].includes(u.protocol))throw Error('Use a ws:// or wss:// URL.');
    this.disconnect();
    this.onStatus('Connecting');
    const ws=new this.Socket(u.href);this.socket=ws;
    ws.onopen=()=>{if(this.socket===ws)this.onStatus('Connected');};
    ws.onmessage=e=>{if(this.socket!==ws)return;try{this.onMessage(JSON.parse(e.data));}catch(err){this.onStatus('Invalid message: '+err.message);}};
    ws.onerror=()=>{if(this.socket===ws)this.onStatus('Connection error — check tracker server');};
    ws.onclose=()=>{if(this.socket===ws){this.socket=null;this.onStatus('Disconnected');}};
  }
  /** Closes the active WebSocket connection if open and emits a `"Disconnected"` status update. */
  disconnect(){
    if(this.socket){const ws=this.socket;this.socket=null;ws.close();}
    this.onStatus('Disconnected');
  }
}
