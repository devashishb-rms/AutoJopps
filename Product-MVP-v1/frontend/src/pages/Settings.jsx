import React, { useContext, useEffect, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { Ctx } from '../App.jsx'
import { get, post, put, del } from '../api.js'

export default function Settings() {
  const { user, refresh, toast } = useContext(Ctx)
  const nav = useNavigate()
  const [p, setP] = useState(null)
  const [st, setSt] = useState(null)
  const [devices, setDevices] = useState([])
  const [code, setCode] = useState(null)
  const [kw, setKw] = useState('')
  const load = async () => { const [a, b, c] = await Promise.all([get('/api/profile'), get('/api/ext/settings'), get('/api/ext/devices')]); setP(a); setSt(b); setDevices(c); setKw((b.search_keywords || []).join(', ')) }
  useEffect(() => { load(); const t = setInterval(() => get('/api/ext/devices').then(setDevices), 5000); return () => clearInterval(t) }, [])
  if (!p || !st) return <div>Loading…</div>
  const d = p.data || {}, pr = p.preferences || {}, nf = p.notify || {}
  const save = async (body) => { setSt(await put('/api/ext/settings', body)); toast('Saved') }
  return <div>
    <div className="topbar"><h1>Settings</h1><button className="btn sec" onClick={() => nav('/app/onboarding')}>Edit profile via the setup wizard</button></div>
    <div className="grid g2">
      <div className="card"><h2>Chrome extension</h2>
        <p className="small muted">The extension applies from your own Chrome. Pair each browser profile once.</p>
        {devices.length ? <table><thead><tr><th>Browser</th><th>Status</th><th>Last seen</th><th></th></tr></thead><tbody>{devices.map(x => <tr key={x.id}><td>{x.name} <span className="muted small">v{x.version || '?'}</span></td><td><span className={'pill ' + (x.online ? (x.status === 'needs_human' ? 'needs_human' : 'submitted') : 'failed')}>{x.online ? x.status : 'offline'}</span></td><td className="small muted">{x.last_seen ? new Date(x.last_seen).toLocaleString('en-IN') : '—'}</td><td><button className="btn sm bad" onClick={async () => { await del(`/api/ext/devices/${x.id}`); load() }}>Unpair</button></td></tr>)}</tbody></table>
          : <div className="alert">No extension paired yet.</div>}
        <div className="row" style={{ marginTop: 10 }}><button className="btn sm" onClick={async () => setCode(await post('/api/ext/pair-code'))}>Generate pairing code</button>{code && <span className="mono" style={{ fontSize: 22, letterSpacing: 5 }}>{code.code}</span>}</div>
        <p className="small muted">Install: chrome://extensions → Developer mode → Load unpacked → the <span className="mono">chrome-extension</span> folder. Then open the popup, enter <span className="mono">{location.origin}</span> and this code.</p>
      </div>
      <div className="card"><h2>Where to apply</h2>
        {Object.entries(st.portal_catalog).map(([k, name]) => <label key={k} className="row"><input type="checkbox" style={{ width: 'auto' }} checked={!!st.portals[k]} onChange={e => save({ portals: { ...st.portals, [k]: e.target.checked } })} />{name}</label>)}
        <label>Jobs that apply on the company's own site</label>
        <select value={st.external_sites} onChange={e => save({ external_sites: e.target.value })}><option value="ask">Ask me each time (recommended)</option><option value="skip">Skip them</option><option value="auto">Fill and submit automatically where the form is recognised</option></select>
        <label>Pace between applications (seconds)</label><input type="number" min={45} max={600} defaultValue={st.pace_seconds} onBlur={e => save({ pace_seconds: +e.target.value })} />
        <label>Search keywords (optional, comma separated; otherwise your target titles are used)</label>
        <div className="row"><input value={kw} onChange={e => setKw(e.target.value)} placeholder="python developer, backend engineer" /><button className="btn sm sec" onClick={() => save({ search_keywords: kw.split(',').map(x => x.trim()).filter(Boolean) })}>Save</button></div>
        <label>Only jobs posted in the last (days)</label><input type="number" min={1} max={30} defaultValue={st.fresh_days} onBlur={e => save({ fresh_days: +e.target.value })} />
      </div>
      <div className="card"><h2>Approval</h2>
        <label className="row"><input type="radio" style={{ width: 'auto' }} checked={user.approval_mode === 'auto'} onChange={async () => { await put('/api/profile/settings', { approval_mode: 'auto' }); refresh(); toast('Auto-submit on') }} />Submit automatically within my caps</label>
        <label className="row"><input type="radio" style={{ width: 'auto' }} checked={user.approval_mode === 'approve_each'} onChange={async () => { await put('/api/profile/settings', { approval_mode: 'approve_each' }); refresh(); toast('You will approve each submission') }} />Ask me in the tab before every submission</label>
        <h3 style={{ marginTop: 14 }}>Alerts &amp; consent</h3>
        <p className="small">Email: {nf.email || '—'} ({nf.email_consent ? 'consented' : 'off'}) · WhatsApp: {nf.whatsapp || '—'} ({nf.whatsapp_consent ? 'consented' : 'off'}){nf.consent_at && <span className="muted"> · recorded {nf.consent_at.slice(0, 19).replace('T', ' ')} UTC</span>}</p>
      </div>
      <div className="card"><h2>Profile &amp; targets</h2><table><tbody>
        {[['Name', d.name || user.name], ['Email', user.email], ['Mobile', d.phone], ['Designation', d.current_designation], ['Experience', d.total_experience_years && `${d.total_experience_years} years`], ['Current CTC', d.current_ctc_lpa && `${d.current_ctc_lpa} LPA`], ['Notice period', d.notice_period_days && `${d.notice_period_days} days`], ['Resume', p.resume?.filename],
          ['Target titles', (pr.designations || []).join(', ')], ['Locations', (pr.locations || []).join(', ')], ['Preferred companies', (pr.companies || []).join(', ')], ['Skip companies', (pr.exclude_companies || []).join(', ')], ['Expected CTC', pr.salary_min_lpa && `${pr.salary_min_lpa}-${pr.salary_max_lpa || '?'} LPA`], ['Target JDs', (p.target_jds || []).map(j => j.title || j.company || 'JD').join(' · ')]].map(([k, v]) => <tr key={k}><td className="muted small">{k}</td><td>{v || '—'}</td></tr>)}
      </tbody></table>
        <h3 style={{ marginTop: 14 }}>Your data (DPDP)</h3>
        <p className="small muted">Delete the resume, profile, answers, applications, run logs, proofs, paired devices, subscription and payment records we hold for you. Your sign-in remains so you can start again.</p>
        <button className="btn bad sm" onClick={async () => { if (confirm('Delete all my data?')) { await post('/api/profile/delete-my-data'); await refresh(); toast('Deleted'); nav('/app/onboarding') } }}>Delete my data</button>
      </div>
    </div>
  </div>
}
