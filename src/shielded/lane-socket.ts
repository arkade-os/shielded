const closeEvent=(code:number,reason:string)=>typeof CloseEvent==='function'?new CloseEvent('close',{code,reason,wasClean:code===1000}):Object.assign(new Event('close'),{code,reason,wasClean:code===1000}) as CloseEvent;

/** The lane's sockets: each closes itself when it is not open within `connectMs`, and `closeAll` closes the ones the relay pool has forgotten. They offer what nostr-tools uses: the four on… properties, and no addEventListener. */
export function laneSockets(Original:typeof WebSocket,connectMs:number){
 const live=new Set<{close():void}>();
 class LaneSocket {
  static readonly CONNECTING=0;static readonly OPEN=1;static readonly CLOSING=2;static readonly CLOSED=3;
  readonly CONNECTING=0;readonly OPEN=1;readonly CLOSING=2;readonly CLOSED=3;
  readyState=0;bufferedAmount=0;binaryType:BinaryType='blob';readonly extensions='';readonly protocol='';
  onopen:((event:Event)=>void)|null=null;onmessage:((event:MessageEvent)=>void)|null=null;onerror:((event:Event)=>void)|null=null;onclose:((event:CloseEvent)=>void)|null=null;
  private socket:WebSocket|undefined;private timer:ReturnType<typeof setTimeout>;
  constructor(readonly url:string,protocols?:string|string[]){
   live.add(this);
   this.timer=setTimeout(()=>this.failed(1006,'relay connection timed out'),connectMs);
   let socket:WebSocket;
   // WebKit throws here when the page's policy blocks the address, where Chromium sends an error event. nostr-tools catches the throw but keeps the rejected connection promise, so that relay would never connect again; an error event clears it.
   try{socket=new Original(url,protocols);}catch{queueMicrotask(()=>this.failed(1006,'relay connection failed'));return;}
   this.socket=socket;
   socket.onopen=event=>{if(this.readyState)return;clearTimeout(this.timer);this.readyState=1;this.onopen?.(event);};
   socket.onmessage=event=>{if(this.readyState===1)this.onmessage?.(event);};
   socket.onerror=event=>{if(this.readyState>=3)return;this.forget();this.readyState=3;this.onerror?.(event);this.onclose?.(closeEvent(1006,''));};
   socket.onclose=event=>{if(this.readyState>=3)return;this.forget();this.readyState=3;this.onclose?.(event);};
  }
  private forget(){clearTimeout(this.timer);live.delete(this);}
  /** What a socket that never opened reports: an error, then a close, and nothing of it left open. */
  private failed(code:number,reason:string){
   if(this.readyState>=3)return;
   this.forget();const socket=this.socket;this.readyState=3;
   if(socket){socket.onopen=socket.onmessage=socket.onerror=socket.onclose=null;try{socket.close();}catch{}}
   this.onerror?.(new Event('error'));this.onclose?.(closeEvent(code,reason));
  }
  send(data:string|ArrayBufferLike|Blob|ArrayBufferView){if(this.readyState===1)this.socket?.send(data as string);}
  close(code=1000,reason=''){
   if(this.readyState>=2)return;
   this.forget();this.readyState=3;
   if(this.socket){this.socket.onopen=this.socket.onmessage=this.socket.onerror=this.socket.onclose=null;try{this.socket.close();}catch{}}
   this.onclose?.(closeEvent(code,reason));
  }
 }
 return {Socket:LaneSocket as unknown as typeof WebSocket,closeAll:()=>{for(const socket of [...live])socket.close();}};
}
