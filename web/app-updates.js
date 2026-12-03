// Keep a running download attached to the app session when Connections unmounts.
const sessions=new WeakMap();
const busy=phase=>['loading','checking','installing'].includes(phase);

function updateInfo(reply) {
  const {currentVersion,latestVersion='',state}=reply || {};
  if (typeof currentVersion!=='string' || !currentVersion.trim() ||
      !['idle','current','available'].includes(state) || (state==='available' && (typeof latestVersion!=='string' || !latestVersion.trim()))) {
    throw Error('Daymark returned incomplete version information. Check again.');
  }
  return {currentVersion,latestVersion:typeof latestVersion==='string'?latestVersion:'',state};
}

export function updatesFor(client) {
  if (sessions.has(client)) return sessions.get(client);
  const android=client.snapshot().platform==='android';
  const base=android?'/native/updates':'/api/updates';
  const listeners=new Set();
  let model={currentVersion:'',latestVersion:'',state:'idle',phase:'ready',error:''};
  const publish=patch=>{
    model={...model,...patch};
    for (const show of listeners) show(model);
  };
  async function run(action,version) {
    if (busy(model.phase)) return;
    if (model.phase==='uncertain' && action!=='load') return;
    if (model.phase==='started' && !(android && action==='check')) return;
    if (action==='install' && (model.state!=='available' || !version || version!==model.latestVersion)) return;
    const wasUncertain=model.phase==='uncertain';
    publish({phase:{load:'loading',check:'checking',install:'installing'}[action],error:''});
    try {
      if (action==='install') {
        const reply=await client.request('POST',base+'/install',{version});
        if (reply?.started!==true) {
          publish({phase:android?'ready':'uncertain',error:'Daymark could not confirm the update started.'});
          return;
        }
        publish({phase:'started'});
      } else {
        const response=action==='load' ? await client.request('GET',base) : await client.request('POST',base+'/check',{});
        publish({...updateInfo(response),phase:'ready'});
      }
    } catch (err) {
      const networkLoss=err?.status===0 || err instanceof TypeError || ['AbortError','TimeoutError','NetworkError'].includes(err?.name);
      const uncertain=wasUncertain || (!android && action==='install' && networkLoss);
      const fallback=action==='check'?'Check your internet connection and try again.':
        action==='install'?'Try the update again.':'Reopen Daymark and refresh the installed version.';
      const message=networkLoss ? fallback : err?.message || fallback;
      const patch={phase:uncertain?'uncertain':'ready',error:uncertain?'':message};
      if (action==='check' || (action==='install' && err?.status===409)) Object.assign(patch,{state:'idle',latestVersion:''});
      publish(patch);
    }
  }
  const session={
    get current(){ return model; },
    subscribe(show){listeners.add(show);show(model);return ()=>listeners.delete(show);},
    load:()=>run('load'),
    check:()=>run('check'),
    install:version=>run('install',version)
  };
  sessions.set(client,session);
  return session;
}
