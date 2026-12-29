const fs = require('node:fs')
const path = require('node:path')
const assert = require('node:assert/strict')
const { _electron } = require(path.join(process.cwd(),'node_modules/playwright-core'))
const [releaseTree, fixtureRoot] = process.argv.slice(2)
const apps = []
const pause = ms => new Promise(resolve=>setTimeout(resolve,ms))
const report = (name,result) => console.log('MATCHED_RECEIPT '+JSON.stringify({name,result}))
const target = {runtime:'host',wslDistro:null}
const account = value => value===null ? 'system' : value==='codex-a' ? 'A' : value==='codex-b' ? 'B' : 'other'
const nameOf = raw => {
  if (!raw) return null
  const name = raw.toLowerCase().split('/').pop()
  if (name === 'codex' || ['bash','zsh','sh','fish','node','python','python3'].includes(name)) return name
  return 'other'
}
const bounded = async (work, ms) => {
  let timer
  try { return await Promise.race([work,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('deadline')),ms)})]) }
  finally { clearTimeout(timer) }
}
async function rpc(page,method,params) {
  const result = await bounded(page.evaluate(({method,params})=>window.api.runtime.call({method,params}),{method,params}),8000)
  if (!result.ok) throw Error('rpc-'+method)
  return result.result
}
async function launch(label,tree) {
  const root=path.join(fixtureRoot,label)
  const runnerHome=process.env.HOME
  const app=await _electron.launch({
    executablePath:require(path.join(process.cwd(),'node_modules/electron')),
    args:[tree,'--disable-renderer-backgrounding','--disable-background-timer-throttling'],
    env:{HOME:runnerHome,USER:process.env.USER,LOGNAME:process.env.LOGNAME,SHELL:'/bin/bash',
      PATH:[path.join(root,'bin'),path.dirname(process.execPath),'/usr/bin','/bin','/usr/sbin','/sbin'].join(':'),
      ...(process.env.SECURITYSESSIONID ? {SECURITYSESSIONID:process.env.SECURITYSESSIONID} : {}),
      FIXTURE_CODEX_PROTOCOL:path.join(root,'bin','codex-fixture.py'),
      TMPDIR:path.join(root,'tmp'),CODEX_HOME:path.join(root,'codex'),CLAUDE_CONFIG_DIR:path.join(root,'claude'),
      ORCA_E2E_HOME_DIR:runnerHome,ORCA_E2E_USER_DATA_DIR:path.join(root,'data'),
      ORCA_DISABLE_MACOS_LOGIN_SHELL:'1',ORCA_BACKGROUND_LAUNCH:'1',ORCA_E2E_HEADLESS:'1',
      ORCA_TELEMETRY_DISABLED:'1',NODE_ENV:'development'},
    timeout:45000
  })
  apps.push(app)
  assert(await app.evaluate(({app},expected)=>app.getPath('userData')===expected,path.join(root,'data')))
  const page=await app.firstWindow({timeout:30000})
  page.setDefaultTimeout(5500)
  await page.setViewportSize({width:1440,height:900})
  await page.waitForFunction(()=>window.__store && window.api?.codexAccounts,null,{timeout:20000})
  for (const label of ['Set up later','Got it','Stay in terminal','Not now','Dismiss notice']) {
    const button=page.getByRole('button',{name:label,exact:true}).first()
    if (await button.isVisible()) await button.press('Enter',{timeout:1600}).catch(()=>{})
  }
  const added=await rpc(page,'repo.add',{path:path.join(root,'project'),kind:'folder',displayName:'Fixture Folder'})
  const {worktrees}=await rpc(page,'worktree.list',{})
  const workspace=worktrees?.find(w=>w.repoId===added.repo.id || w.projectId===added.repo.id)
  assert(workspace)
  return {app,page,worktree:workspace.id,label}
}
async function closeMenus(page) {
  for (let i=0;i<3 && await page.getByRole('menu').count();i++) await page.keyboard.press('Escape')
}
async function openCodex(page) {
  await closeMenus(page)
  const direct=page.getByRole('button',{name:'Open Codex details and account switcher'})
  if (await direct.first().isVisible()) await direct.first().press('Enter')
  else {
    await page.getByRole('button',{name:'Usage',exact:true}).first().press('Enter')
    const trigger=page.getByRole('menu').first().getByRole('menuitem').filter({hasText:/^Codex/i}).first()
    await trigger.focus()
    await trigger.press('ArrowRight')
  }
  const menu=page.getByRole('menu').last()
  await menu.locator('[data-variant="account-row"]').first().waitFor()
  return menu
}
async function inspect(page,ptyId) {
  const value=await bounded(page.evaluate(async ptyId=>{
    const [standard,foreground,stale,lanes,selection]=await Promise.all([
      window.api.pty.inspectProcess(ptyId,{scanChildProcesses:true}),
      window.api.pty.inspectProcess(ptyId,{foregroundOnly:true}),
      window.api.codexAccounts.listStalePanes({ptyIds:[ptyId]}),
      window.api.codexAccounts.listRecordedPaneLanes({ptyIds:[ptyId]}),
      window.api.codexAccounts.list()
    ])
    const notice=window.__store.getState().codexRestartNoticeByPtyId[ptyId]
    return {standard,foreground,stale,lane:lanes[ptyId],chosen:selection.activeAccountId,
      notice:notice ? {dismissed:!!notice.dismissed,requested:!!notice.restartRequested} : null}
  },ptyId),6500)
  const shape=p=>({name:nameOf(p.foregroundProcess),children:p.hasChildProcesses,
    verdict:p.foregroundObservation?.verdict ?? p.verdict ?? null,
    source:p.foregroundObservation?.source ?? null,kind:p.foregroundObservation?.foregroundKind ?? null,
    observedName:nameOf(p.foregroundObservation?.processName)})
  return {standard:shape(value.standard),foreground:shape(value.foreground),
    stale:value.stale.map(row=>({launch:account(row.launchAccountId),chosen:account(row.activeAccountId)})),
    lane:value.lane==='host' ? 'host' : value.lane ? 'other' : null,
    chosen:account(value.chosen),notice:value.notice}
}
async function marker(page,handle) {
  const value=await rpc(page,'terminal.read',{terminal:handle,limit:50})
  return JSON.stringify(value.terminal).includes('Fixture Codex raw foreground')
}
async function measure(env,destination,iteration) {
  const {page,worktree,label}=env
  const outcome={build:label,destination,iteration,before:null,after:null,noticed:false}
  let handle, ptyId
  const paneNotice=page.getByRole('button',{name:'Restart',exact:true})
  let stage='select A'
  try {
    await closeMenus(page)
    await page.evaluate(async target=>{
      await window.api.codexAccounts.select({...target,accountId:'codex-a'})
      const s=window.__store.getState()
      await s.fetchSettings()
      await s.refreshCodexRateLimitsForTarget(target)
    },target)
    stage='launch fresh terminal'
    const launched=await rpc(page,'agent.launch',{agent:'codex',surface:'terminal',presentation:'focused',target:{kind:'existing',worktree}})
    handle=launched.outcome?.handle
    assert(handle)
    stage='wait for native raw foreground'
    const expires=Date.now()+11000
    while (Date.now()<expires) {
      const result=await rpc(page,'terminal.list',{handles:[handle],includePreview:false})
      ptyId=result.terminals.find(t=>t.handle===handle)?.ptyId
      if (ptyId) {
        outcome.before=await inspect(page,ptyId)
        if (outcome.before.foreground.name==='codex' && outcome.before.chosen==='A' &&
            !outcome.before.stale.length && await marker(page,handle)) break
      }
      await pause(250)
    }
    assert(ptyId && outcome.before?.foreground.name==='codex' && outcome.before.chosen==='A' &&
           !outcome.before.stale.length && await marker(page,handle))
    outcome.before.visible=await paneNotice.first().isVisible()
    stage='pick via status bar menu'
    const text=destination==='B'?'codex-b@example.invalid':'System default'
    const chosen=()=>page.evaluate(async()=> (await window.api.codexAccounts.list()).activeAccountId)
    const wanted=destination==='B'?'codex-b':null
    outcome.menuAttempts=0
    for (let attempt=1;attempt<=3;attempt++) {
      outcome.menuAttempts=attempt
      try {
        const menu=await openCodex(page)
        await menu.locator('[data-variant="account-row"]').filter({hasText:text}).first().press('Enter')
        break
      } catch (error) {
        if (await chosen()===wanted) break
        if (attempt===3) throw error
        await closeMenus(page)
        await pause(350)
      }
    }
    stage='measure notice for twelve seconds'
    const until=Date.now()+12000
    while (Date.now()<until) {
      if (await paneNotice.first().isVisible()) {
        outcome.noticed=true
        outcome.noticeMs=12000-(until-Date.now())
        break
      }
      await pause(200)
    }
    outcome.after=await inspect(page,ptyId)
    outcome.after.visible=await paneNotice.first().isVisible()
    if (outcome.after.chosen!==destination) outcome.blocked='menu did not change the selection'
  } catch (error) {
    outcome.blocked=stage
    outcome.error=error.name
    if (ptyId && !outcome.after) {
      outcome.after=await inspect(page,ptyId).catch(()=>null)
      if (outcome.after) outcome.after.visible=await paneNotice.first().isVisible().catch(()=>false)
    }
  } finally {
    if (handle) {
      try { await rpc(page,'terminal.close',{terminal:handle}) }
      catch { outcome.cleanup='terminal close failed' }
    }
    await closeMenus(page).catch(()=>{})
  }
  report('trial',outcome)
  return outcome
}
async function extra({page,label}) {
  try {
    const menu=await openCodex(page)
    await menu.locator('[data-variant="account-row"]').filter({hasText:'System default'}).first().press('Enter')
    await closeMenus(page)
    const selected=await page.evaluate(async()=> (await window.api.codexAccounts.list()).activeAccountId)
    report('System default selection',{build:label,selected:account(selected)})
    const reopened=await openCodex(page)
    const marked=await reopened.locator('[data-variant="account-row"][aria-current="true"]').filter({hasText:'System default'}).first().isVisible()
    report('System default menu',{build:label,selected:account(selected),marked})
  } catch (error) { report('System default menu',{build:label,blocked:error.name}) }
  try {
    await closeMenus(page)
    await page.evaluate(async()=>{
      await window.api.codexAccounts.select({accountId:'codex-b'})
      const s=window.__store.getState()
      await s.fetchSettings()
      s.openSettingsTarget({pane:'accounts',repoId:null})
      s.openSettingsPage()
    })
    const section=page.locator('#accounts-codex')
    const collapsed=section.locator('button[aria-controls="accounts-codex-details"][aria-expanded="false"]')
    if (await collapsed.isVisible()) await collapsed.press('Enter')
    await section.locator('[data-saved-account="codex-a"]').getByRole('button',{name:/More actions for/}).press('Enter')
    await page.getByRole('menuitem',{name:/^Remove/}).press('Enter')
    await page.getByRole('button',{name:'Remove account',exact:true}).press('Enter')
    const removed=await page.evaluate(async()=>{
      const state=await window.api.codexAccounts.list()
      return state.activeAccountId==='codex-b' && state.accounts.length===1 && state.accounts[0].id==='codex-b'
    })
    report('Remove',{build:label,removed})
  } catch (error) { report('Remove',{build:label,blocked:error.name}) }
}
async function main() {
  assert(process.platform==='darwin' && process.env.GITHUB_ACTIONS==='true' && process.env.RUNNER_ENVIRONMENT==='github-hosted')
  const release=await launch('release',releaseTree)
  const candidate=await launch('candidate',process.cwd())
  const results=[]
  for (let repetition=1;repetition<=8;repetition++) {
    for (const destination of ['system','B']) {
      for (const env of repetition%2 ? [release,candidate] : [candidate,release]) {
        const entry=await measure(env,destination,repetition)
        results.push(entry)
        if (entry.cleanup) throw Error('Could not close the measured terminal')
        if (entry.blocked==='wait for native raw foreground' && repetition===1) {
          throw Error('Native foreground preflight failed')
        }
      }
    }
  }
  const counts={}
  for (const env of [release,candidate]) {
    counts[env.label]={}
    for (const destination of ['system','B']) {
      const entries=results.filter(r=>r.build===env.label && r.destination===destination)
      counts[env.label][destination]={valid:entries.filter(r=>!r.blocked).length,
        noticed:entries.filter(r=>!r.blocked && r.noticed).length}
    }
  }
  report('counts',counts)
  const complete=results.length===32 && !results.some(r=>r.blocked)
  const equal=['system','B'].every(d=>counts.release[d].noticed===counts.candidate[d].noticed)
  if (complete && equal) for (const env of [release,candidate]) await extra(env)
  if (!complete || !equal) process.exitCode=1
}
main().catch(error=>{report('driver',{blocked:error.name});process.exitCode=1}).finally(async()=>{
  await Promise.all(apps.map(app=>bounded(app.close(),7000).catch(()=>{})))
  process.exit(process.exitCode ?? 0)
})
