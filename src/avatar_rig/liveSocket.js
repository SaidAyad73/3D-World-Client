/** Browser WebSocket client for the tracker server, with explicit connect /
 * disconnect. No camera permission or dependency on Python from the browser. */
/** WebSocket client for connecting to the local tracking server with explicit lifecycle callbacks. */
export class LiveSocket{
  constructor({onMessage,onStatus},Socket=globalThis.WebSocket){
    this.onMessage=onMessage;this.onStatus=onStatus;this.Socket=Socket;this.socket=null;
  }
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
  disconnect(){
    if(this.socket){const ws=this.socket;this.socket=null;ws.close();}
    this.onStatus('Disconnected');
  }
}
