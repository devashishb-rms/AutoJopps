import React, { useContext, useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { Ctx } from '../App.jsx'
import { get, post, fmt, STATE_LABEL } from '../api.js'

export default function Dashboard() {
  const { refresh, toast } = useContext(Ctx)
  const [st, setSt] = useState(null)
  const [apps, setApps] = useState(null)
  const [notes, setNotes] = useState([])
  const [err, setErr] = useState('')
  const load = async () => { try { const [a, b, c] = await Promise.all([get('/api/agent/status'), get('/api/applications'), get('/api/notifications')]); setSt(a); setApps(b); setNotes(c) } catch (x) { setErr(x.message) } }
  useEffect(() => { load(); const t = setInterval(load, 4000); return () => clearInterval(t) }, [])
  if (!st || !apps) return <div>Loading…</div>
  const toggle = async () => { setErr(''); try { await post('/api/agent/toggle', { enabled: !st.enabled }); await refresh(); await load() } catch (x) { setErr(x.message) } }
  const waiting = apps.applications.filter(a => a.state === 'needs_human' || a.state === 'awaiting_approval')
  const active = apps.applications.find(a => a.id === st.active_application)
  const f = apps.funnel, ext = st.extension
  const extPill = !ext.paired ? ['', 'extension not paired'] : !ext.online ? ['failed', 'extension offline'] : ext.status === 'needs_human' ? ['needs_human', 'needs you'] : ext.status === 'running' ? ['submitted', 'extension working'] : ['queued', 'extension online']
  return <div>
    <div className="topbar"><div><h1>Overview</h1><div className="muted small">Plan: <b>{st.plan_name || 'none'}</b>{st.caps && <> · today {st.used_today}/{st.caps.daily_cap} · this month {st.used_month}/{st.caps.monthly_cap}</>}</div></div>
      <div className="row"><span className={'pill ' + extPill[0]}>{extPill[1]}</span>
        <button className={'btn ' + (st.enabled ? 'bad' : '')} onClick={toggle}>{st.enabled ? 'Pause agent' : 'Start agent'}</button></div></div>
    {err && <div className="alert">{err}</div>}
    {!ext.paired && <div className="alert"><b>Install and pair the Chrome extension to start applying.</b> It works inside your own Chrome where you are signed in to the portals. <Link to="/app/settings">Pair now →</Link></div>}
    {ext.paired && !ext.online && st.enabled && <div className="alert">The extension is not reachable right now. Open Chrome on the computer where you paired it and make sure the AutoJopps extension is enabled.</div>}
    <div className="grid g4" style={{ marginBottom: 14 }}>
      {[['Submitted', f.submitted], ['Viewed by recruiter', f.viewed], ['In process', f.in_process], ['Shortlisted', f.shortlisted]].map(([l, n]) => <div key={l} className="card kpi"><div className="n">{n}</div><div className="l">{l}</div></div>)}
    </div>
    <div className="grid g2">
      <div className="card">
        <div className="row" style={{ justifyContent: 'space-between' }}><h2>Agent</h2><span className={'pill ' + (st.enabled ? 'submitted' : '')}>{st.enabled ? 'running' : 'paused'}</span></div>
        {active ? <div><p><b>{active.job.title}</b> at {active.job.company} · <span className={'pill ' + active.state}>{STATE_LABEL[active.state]}</span> <span className="muted small">on {active.job.portal}</span></p>
          {(active.state === 'needs_human' || active.state === 'awaiting_approval') && <HitlNote app={active} onDone={load} />}
          {active.state === 'queued' && <p className="small muted">Queued; the extension picks it up on its next tick (within a minute).</p>}
        </div> : <p className="muted">Nothing in progress. {st.enabled ? 'The extension discovers and queues the next matching job on its next tick.' : 'Start the agent to begin.'}</p>}
        <h3 style={{ marginTop: 14 }}>Portals</h3>
        <div className="row small">{Object.entries(ext.portals_logged_in || {}).length === 0 ? <span className="muted">Sign-in status appears once the extension visits a portal.</span>
          : Object.entries(ext.portals_logged_in).map(([k, v]) => <span key={k} className={'pill ' + (v ? 'submitted' : 'failed')}>{k}: {v ? 'signed in' : 'not signed in'}</span>)}</div>
      </div>
      <div className="card">
        <h2>Funnel</h2>
        <div className="funnel" style={{ marginTop: 10 }}>{[['Discovered', f.discovered], ['Matched', f.matched], ['Submitted', f.submitted], ['Viewed', f.viewed], ['In process', f.in_process], ['Shortlisted', f.shortlisted]].map(([l, n]) =>
          <div key={l} style={{ height: `${Math.max(14, 100 * n / Math.max(1, f.discovered))}%` }}><b>{n}</b>{l}</div>)}</div>
        <h3 style={{ marginTop: 16 }}>Needs you ({waiting.length})</h3>
        {waiting.length === 0 ? <p className="muted small">Nothing waiting. When the extension needs you it asks in the Chrome tab and alerts you here, by email and WhatsApp (per your consent).</p>
          : waiting.map(a => <div key={a.id} className="alert"><b>{a.job.title}</b> at {a.job.company}: {a.hitl.kind === 'question' ? a.hitl.question : (a.hitl.hint || a.hitl.kind)} <span className="muted small">· go to the Chrome tab the extension opened</span></div>)}
        <h3 style={{ marginTop: 16 }}>Recent alerts</h3>
        <table><tbody>{notes.slice(0, 6).map(n => <tr key={n.id}><td className="small">{n.title}<div className="muted">{n.body}</div></td><td className="small muted" style={{ whiteSpace: 'nowrap' }}>{n.channel}{n.delivered !== 'in_app' && ` · ${n.delivered}`}<br />{fmt(n.at)}</td></tr>)}</tbody></table>
      </div>
    </div>
    <div className="card" style={{ marginTop: 14 }}>
      <div className="row" style={{ justifyContent: 'space-between' }}><h2>Top matches</h2><Link to="/app/applications">All applications →</Link></div>
      <table><thead><tr><th>Score</th><th>Role</th><th>Portal</th><th>Why</th><th>State</th><th></th></tr></thead><tbody>
        {apps.applications.filter(a => a.state !== 'skipped' || a.score >= 20).sort((a, b) => b.score - a.score).slice(0, 8).map(a => <tr key={a.id}>
          <td><b>{a.score > 100 ? 'pinned' : a.score}</b></td><td><b>{a.job.title}</b><div className="muted small">{a.job.company} · {a.job.location} {a.job.salary && `· ${a.job.salary}`}</div></td>
          <td className="small">{a.job.portal}{a.job.apply_kind === 'external' && <div className="muted">company site</div>}</td>
          <td className="small">{(a.reasons || []).slice(0, 4).map(r => <span key={r} className="tag">{r}</span>)}</td><td><span className={'pill ' + a.state}>{STATE_LABEL[a.state]}</span></td>
          <td>{['matched', 'skipped', 'failed'].includes(a.state) && <button className="btn sm sec" onClick={async () => { try { await post(`/api/agent/apply/${a.id}`); toast('Queued for the extension'); load() } catch (x) { setErr(x.message) } }}>Apply next</button>}</td></tr>)}
        {apps.applications.length === 0 && <tr><td colSpan={6} className="muted">No jobs discovered yet. Start the agent; the extension runs the first search within a minute.</td></tr>}
      </tbody></table>
    </div>
  </div>
}

export function HitlNote({ app, onDone }) {
  const h = app.hitl || {}
  const title = { login: 'Sign in needed', otp: 'OTP needed', captcha: 'Human check', question: 'A question needs your answer', approve: 'Approve submission', external: 'Company career site', blocked: 'Portal is blocking automation' }[h.kind] || 'Your help is needed'
  return <div className="alert" style={{ padding: 14 }}>
    <h3>{title}</h3><p className="small">{h.question || h.hint || 'The extension paused in the Chrome tab it opened.'}</p>
    <p className="small muted">Switch to that Chrome tab: the AutoJopps panel (bottom-right) shows the same request with <b>Continue</b> / <b>Skip</b>. Answers you give there are remembered for next time.</p>
    <div className="row"><button className="btn sm sec" onClick={async () => { await post(`/api/agent/skip/${app.id}`); onDone && onDone() }}>Skip this job</button></div>
  </div>
}
