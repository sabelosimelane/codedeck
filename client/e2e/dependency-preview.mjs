// Run from the repository root with Playwright, Chrome and esbuild installed.
// In-memory browser fixture. No workflow, host filesystem or provider is contacted.
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { chromium } from 'playwright';

const bundle = await build({
  stdin: {
    resolveDir: process.cwd(),
    contents: `
      import React from 'react';
      import {createRoot} from 'react-dom/client';
      import DependencyPreview from './client/src/components/pipelines/DependencyPreview.jsx';
      import './client/src/components/pipelines/RunWorkflowDialog.css';
      const onResult = (_, result) => document.querySelector('output').textContent = result?.digest || 'pending';
      createRoot(document.querySelector('main')).render(React.createElement(DependencyPreview,{intentKey:'{}',onResult}));
    `,
  },
  bundle: true, write: false, outfile: 'preview.js',
});
const assets = new Map(bundle.outputFiles.map(f=>[f.path.split('/').at(-1),f.text]));
const browser = await chromium.launch({channel:'chrome',headless:true});
try {
  const page = await browser.newPage({viewport:{width:390,height:844}});
  page.setDefaultTimeout(4000);
  await page.route('**/*',route=>{
    const url = new URL(route.request().url());
    assert.equal(url.hostname,'example.test');
    if (url.pathname==='/') return route.fulfill({contentType:'text/html',body:
      '<meta name="viewport" content="width=device-width"><main></main><output hidden></output><link rel="stylesheet" href="/preview.css"><script src="/preview.js"></script>'});
    if (assets.has(url.pathname.slice(1))) return route.fulfill({
      contentType:url.pathname.endsWith('.css')?'text/css':'application/javascript',body:assets.get(url.pathname.slice(1)),
    });
    assert.equal(url.pathname,'/api/pipelines/runs/preflight');
    const ready=route.request().postDataJSON().decisions.length===1;
    return route.fulfill({json:{
      digest:'b'.repeat(64), ready, pendingCount:ready?0:1,
      data:[
        {id:'live',label:'Live rollout',source:'integration.md',critical:false,available:false,check:'Check after the run',reason:'Left to a person. The run does not wait for it.'},
        {id:'report',label:'Report schema',source:'report.md',critical:true,available:false,check:'Consumer accepts report',reason:'Only a mock is available'},
      ],
      page:{currentPage:0,size:20,totalPages:1,totalElements:2,hasNextPage:false},
    }});
  });
  for (const action of ['provide','replace','narrow','defer']) {
    await page.goto('http://example.test/');
    const choice=page.getByLabel('Decision for Report schema');
    await choice.selectOption(action);
    assert.equal(await page.getByText('Live rollout').count(),1);
    await choice.press('Tab');
    await page.keyboard.type('Test reason');
    await page.keyboard.press('Tab');
    await page.keyboard.type('fixture.json');
    await page.getByRole('button',{name:'Rescan dependencies'}).press('Enter');
    await page.getByText('Ready to start').waitFor();
    await page.getByText('1 check for you after the run').waitFor();
    assert.equal(await page.locator('output').textContent(),'b'.repeat(64));
    assert.equal(await page.getByRole('combobox').count(),0);
    assert.equal(await page.getByRole('textbox').count(),0);
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  }
} finally {
  await browser.close();
}
