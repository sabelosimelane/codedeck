import React, {useEffect, useState} from 'react';
import {previewDependencies} from '../../utils/pipelinesApi';
import {Button, Note, TextInput, Select} from '../ui/index.jsx';

const choices = {
  provide: 'Local file path for the authorised contract or fixture',
  replace: 'Equivalent check and expected result',
  narrow: 'Behaviour removed from scope and remaining risk',
  defer: 'Follow-up and evidence still needed (unverified)',
};

export default function DependencyPreview({intentKey,onResult}) {
  const [rows,setRows] = useState([]);
  const [decisions,setDecisions] = useState([]);
  const [additions,setAdditions] = useState([]);
  const [name,setName] = useState('');
  const [revision,setRevision] = useState(0);
  const [status,setStatus] = useState('Checking dependencies…');
  const [error,setError] = useState('');
  const [scanning,setScanning] = useState(true);
  useEffect(()=>{
    if (!scanning) return;
    const controller = new AbortController();
    const {signal} = controller;
    const timer=setTimeout(async()=>{
      try {
        const result=await previewDependencies({intent:JSON.parse(intentKey),decisions,additions},signal);
        if (signal.aborted) return;
        setRows(result.data);
        setStatus(result.ready ? result.data.length ? 'Dependency decisions reviewed' : 'No dependencies detected' : result.pendingCount+' dependency decisions needed');
        if(result.ready) onResult(intentKey,{digest:result.digest,decisions,additions});
      } catch(e) {
        if(!signal.aborted) {setStatus('Check incomplete');setError(e.message);}
      } finally {
        if(!signal.aborted) setScanning(false);
      }
    },120);
    return ()=>{clearTimeout(timer);controller.abort();};
  },[intentKey,scanning,revision,decisions,additions,onResult]);

  function invalidate(message) {
    onResult(intentKey,null);
    setScanning(false);
    setStatus(message);
    setError('');
  }
  function rescan(){
    invalidate('Checking dependencies…');
    setRevision(n=>n+1);
    setScanning(true);
  }
  function edit(id,change){
    invalidate('Rescan to check your changes');
    const next={...decisions.find(d=>d.id===id),id,...change};
    setDecisions([...decisions.filter(d=>d.id!==id),...(next.action?[next]:[])]);
  }
  return <section className="run-dependencies" aria-label="Dependency checks">
    <strong>Before launch</strong>
    <span aria-live="polite">{status}</span>
    {error && <Note role="alert" tone="danger">{error}</Note>}
    {rows.map(item=>{
      const d=decisions.find(entry=>entry.id===item.id);
      return <div key={item.id}>
        <strong>{item.label}</strong> · {item.critical?'Critical':'Optional'} · {item.available?'Available':'Missing'}
        <p>{item.source} · {item.check}</p>
        <p>{item.reason}</p>
        {(!item.available || d) && <Select label={'Decision for '+item.label} value={d?.action ?? ''} onChange={action=>edit(item.id,{action,reason:'',value:''})}>
          <option value="">Choose an action</option>
          <option value="provide">Provide a local contract</option>
          <option value="replace">Use an equivalent check</option>
          <option value="narrow">Narrow scope</option>
          <option value="defer">Defer as unverified</option>
        </Select>}
        {d && <>
          <TextInput placeholder="Reason for this decision" maxLength={1000} label={'Reason for '+item.label} value={d.reason} onChange={reason=>edit(item.id,{reason})}/>
          <TextInput maxLength={1000} label={'Evidence or follow-up for '+item.label} value={d.value} placeholder={choices[d.action]} onChange={value=>edit(item.id,{value})}/>
        </>}
      </div>;
    })}
    {additions.map(label => <Button key={label} onClick={() => {
      const dependency = rows.find(row => row.source === 'owner' && row.label === label);
      setDecisions(decisions.filter(d => d.id !== dependency?.id));
      setAdditions(additions.filter(name => name !== label));
      rescan();
    }}>Remove {label}</Button>)}
    <TextInput placeholder="Additional dependency" maxLength={500} label="Additional dependency" value={name} onChange={value=>{setName(value);invalidate('Add the dependency or clear the field and rescan');}}/>
    <div className="run-dependency-actions">
      <Button disabled={!name.trim() || additions.includes(name.trim()) || additions.length >= 100} onClick={()=>{setAdditions([...additions,name.trim()]);setName('');rescan();}}>Add dependency</Button>
      <Button disabled={!!name || decisions.some(d=>!d.reason.trim()||!d.value.trim())} onClick={rescan}>Rescan dependencies</Button>
      <Button onClick={()=>invalidate('On hold. Rescan when ready.')}>Hold</Button>
    </div>
  </section>;
}
