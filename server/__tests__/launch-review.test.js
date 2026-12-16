import {it,expect} from 'vitest';
import { reviewLaunch, choiceErrors } from '../pipelines/launch-review.js';

const args = {input:'Critical dependency: reader',roots:['/tmp'],host:'local',progressFile:null,
  identity:{revision:1},choices:{decisions:[],additions:[]}};
const valid = {id:'abc',action:'replace',reason:'equivalent',value:'check response'};
it.each([{decisions:null},{additions:null},{additions:[' ','a','a']},{additions:['a','a']},{decisions:[valid,valid]},
  ...['id','action','reason','value','extra'].map(k=>({decisions:[{...valid,[k]:null}]}))])('rejects malformed owner data %j', bad=>{
  expect(choiceErrors({...args.choices,...bad},false).length).toBeGreaterThan(0);
});
it.each(['defer','replace','narrow'])('binds %s to current documents and revision',async action=>{
  const original=await reviewLaunch(args);
  expect(original.pendingCount).toBe(1);
  const decisions=[{...valid,id:original.body.dependencies[0].id,action}];
  const options={...args,choices:{decisions,additions:[]}};
  const reviewed=await reviewLaunch(options);
  expect(reviewed.pendingCount).toBe(0);
  expect((await reviewLaunch(options)).digest).toEqual(reviewed.digest);
  expect((await reviewLaunch({...options,identity:{revision:2}})).digest).not.toEqual(reviewed.digest);
  await expect(reviewLaunch({...options,input:'other'})).rejects.toMatchObject({status:409});
});
it('rejects bad digests and unsafe supplied proof',async()=>{
  expect(choiceErrors({...args.choices,digest:'abc'},true)).not.toEqual([]);
  const id=(await reviewLaunch(args)).body.dependencies[0].id;
  await expect(reviewLaunch({...args,choices:{decisions:[{...valid,id,action:'provide',value:'../x.json'}], additions:[]}})).rejects.toMatchObject({status:400});
});

// A new task gains its lineage between the reviewed source inspection and the destination one:
// lineage is provenance kept in the snapshot, not something the owner reviewed (Spec §3, §4).
it('keeps lineage in the snapshot body but out of the reviewed digest', async () => {
  const before = await reviewLaunch({ ...args, lineage: { taskId: null, predecessorRunIds: [], originalBases: {} } });
  const after = await reviewLaunch({ ...args, lineage: { taskId: '5f0c1a2b-3c4d-4e5f-8a9b-0c1d2e3f4a5b', predecessorRunIds: [], originalBases: { app: 'a'.repeat(40) } } });
  expect(after.digest).toEqual(before.digest);
  expect(after.body.lineage.taskId).toBe('5f0c1a2b-3c4d-4e5f-8a9b-0c1d2e3f4a5b');
  expect((await reviewLaunch(args)).digest).toEqual(before.digest);
});
