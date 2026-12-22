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
  const [blockers,setBlockers] = useState([]);
  const [optionalCount,setOptionalCount] = useState(0);
  const [decisions,setDecisions] = useState([]);
  const [status,setStatus] = useState('Checking dependencies…');
  const [error,setError] = useState('');
  const [scanning,setScanning] = useState(true);
  useEffect(()=>{
    if (!scanning) return;
    const controller = new AbortController();
    const {signal} = controller;
    const timer=setTimeout(async()=>{
      try {
        const result=await previewDependencies({intent:JSON.parse(intentKey),decisions,additions:[]},signal);
        if (signal.aborted) return;
        const decided = new Set(decisions.map(d=>d.id));
        setBlockers(result.data.filter(item=>item.critical && !item.available && !decided.has(item.id)));
        setOptionalCount(result.data.filter(item=>!item.critical).length);
        setStatus(result.ready ? 'Ready to start' : result.pendingCount+' unresolved '+(result.pendingCount===1?'dependency':'dependencies'));
        if(result.ready) onResult(intentKey,{digest:result.digest,decisions,additions:[]});
      } catch(e) {
        if(!signal.aborted) {
          // Field errors explain what was refused; the problem title alone ("One or more fields
          // failed validation.") leaves the owner with no next step.
          const details = Array.isArray(e.errors)
            ? [...new Set(e.errors.map(item => typeof item?.message === 'string' ? item.message.trim() : '').filter(Boolean))]
            : [];
          setStatus('Check incomplete');
          setError(details.length ? details.join(' ') : e.message);
        }
      } finally {
        if(!signal.aborted) setScanning(false);
      }
    },120);
    return ()=>{clearTimeout(timer);controller.abort();};
  },[intentKey,scanning,decisions,onResult]);

  function invalidate(message) {
    onResult(intentKey,null);
    setScanning(false);
    setStatus(message);
    setError('');
  }
  function rescan(){
    invalidate('Checking dependencies…');
    setOptionalCount(0);
    setScanning(true);
  }
  function edit(id,change){
    invalidate('Rescan to check your changes');
    const next={...decisions.find(d=>d.id===id),id,...change};
    setDecisions([...decisions.filter(d=>d.id!==id),...(next.action?[next]:[])]);
  }
  return <section className="run-dependencies" aria-label="Dependency checks">
    <strong aria-live="polite">{status}</strong>
    {optionalCount > 0 && <span>{optionalCount} optional {optionalCount===1?'check':'checks'} tracked separately</span>}
    {error && <Note role="alert" tone="danger">{error}</Note>}
    {blockers.map(item=>{
      const d=decisions.find(entry=>entry.id===item.id);
      return <div key={item.id}>
        <strong>{item.label}</strong>
        <p>{item.source}{item.check !== 'Verify '+item.label && ' · '+item.check}</p>
        <p>{item.reason}</p>
        <Select label={'Decision for '+item.label} value={d?.action ?? ''} onChange={action=>edit(item.id,{action,reason:'',value:''})}>
          <option value="">Choose an action</option>
          <option value="provide">Provide a local contract</option>
          <option value="replace">Use an equivalent check</option>
          <option value="narrow">Narrow scope</option>
          <option value="defer">Defer as unverified</option>
        </Select>
        {d && <>
          <TextInput placeholder="Reason for this decision" maxLength={1000} label={'Reason for '+item.label} value={d.reason} onChange={reason=>edit(item.id,{reason})}/>
          <TextInput maxLength={1000} label={'Evidence or follow-up for '+item.label} value={d.value} placeholder={choices[d.action]} onChange={value=>edit(item.id,{value})}/>
        </>}
      </div>;
    })}
    <div className="run-dependency-actions">
      <Button disabled={scanning || decisions.some(d=>!d.reason.trim()||!d.value.trim())} onClick={rescan}>Rescan dependencies</Button>
      {error && decisions.length > 0 && <Button onClick={()=>{setDecisions([]);rescan();}}>Clear launch decisions and rescan</Button>}
    </div>
  </section>;
}
