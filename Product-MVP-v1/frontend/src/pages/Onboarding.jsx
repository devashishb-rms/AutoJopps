import React, { useContext, useEffect, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { Ctx } from '../App.jsx'
import { get, post, put } from '../api.js'
import PlanPicker from './PlanPicker.jsx'

const STEPS = ['Resume', 'Your profile', 'Target job', 'Target JDs', 'Alerts & consent', 'Plan', 'Chrome extension', 'Go live']
const WORK = ['remote', 'hybrid', 'wfo']

export default function Onboarding() {
  const { user, refresh, toast } = useContext(Ctx)
  const nav = useNavigate()
  const [step, setStep] = useState(Math.min(user.onboarding_step, 7))
  const [p, setP] = useState(null)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  const load = async () => setP(await get('/api/profile'))
  useEffect(() => { load() }, [])
  if (!p) return <div>Loading…</div>
  const go = async (n) => { setErr(''); await refresh(); await load(); setStep(n) }
  const wrap = async (fn, next) => { setBusy(true); setErr(''); try { await fn(); await go(next) } catch (x) { setErr(x.message) } finally { setBusy(false) } }
  const d = p.data || {}, pr = p.preferences || {}

  return (
    <div>
      <div className="topbar"><h1>Set up AutoJopps</h1><span className="muted small">About 5 minutes. You can change everything later.</span></div>
      <div className="steps">{STEPS.map((s, i) => <div key={s} className={i === step ? 'on' : i < step ? 'done' : ''}>{i + 1}. {s}</div>)}</div>
      {err && <div className="alert">{err}</div>}

      {step === 0 && <div className="card">
        <h2>Upload your resume</h2>
        <p className="muted">PDF, DOCX or TXT. We read it to pre-fill the next form; you review every field.</p>
        <input type="file" accept=".pdf,.docx,.txt,.md" onChange={async e => {
          const f = e.target.files[0]; if (!f) return
          const fd = new FormData(); fd.append('file', f)
          await wrap(async () => { const r = await post('/api/profile/resume', fd); toast(`Parsed with ${r.parser} parser`) }, 1)
        }} />
        {p.resume && <p className="small">Current: <b>{p.resume.filename}</b> ({p.resume.parser}) · <a href="#" onClick={e => { e.preventDefault(); go(1) }}>keep it and continue</a></p>}
      </div>}

      {step === 1 && <FormStep d={d} busy={busy} onSave={(data) => wrap(() => put('/api/profile/form', { data }), 2)} back={() => setStep(0)} />}

      {step === 2 && <PrefsStep pr={pr} d={d} busy={busy} onSave={(preferences) => wrap(() => put('/api/profile/preferences', { preferences }), 3)} back={() => setStep(1)} />}

      {step === 3 && <JDStep jds={p.target_jds} busy={busy} onSave={(target_jds) => wrap(() => put('/api/profile/target-jds', { target_jds }), 4)} back={() => setStep(2)} />}

      {step === 4 && <NotifyStep nf={p.notify} email={user.email} busy={busy} onSave={(body) => wrap(() => put('/api/profile/notify', body), 5)} back={() => setStep(3)} />}

      {step === 5 && <div className="card"><h2>Choose a plan</h2><p className="muted">Caps are enforced per day and per month. Change or cancel any time.</p>
        <PlanPicker onDone={() => go(6)} /><div className="row" style={{ marginTop: 10 }}><button className="btn sec" onClick={() => setStep(4)}>Back</button></div></div>}

      {step === 6 && <ExtensionStep onDone={() => wrap(() => put('/api/profile/step', { step: 7 }), 7)} back={() => setStep(5)} />}

      {step === 7 && <div className="card"><h2>You are set</h2>
        <p>Keep Chrome open and signed in to your portals. AutoJopps will discover roles, score them against your targets, tailor a note, and apply within your plan's caps, one job at a time, at a human pace. You can watch it work in the tab it opens, and pause any time from the extension or this dashboard.</p>
        <div className="ok">Human help is a normal part of the flow: when an OTP, a human check or an unusual question comes up, the extension asks you in the tab and you also get an alert by email / WhatsApp (per your consent).</div>
        <div className="row"><button className="btn" disabled={busy} onClick={async () => { setBusy(true); try { await post('/api/agent/toggle', { enabled: true }); await refresh(); nav('/app') } catch (x) { setErr(x.message) } finally { setBusy(false) } }}>Start applying</button>
          <button className="btn sec" onClick={async () => { await refresh(); nav('/app') }}>Go to overview without starting</button></div></div>}
    </div>
  )
}

function FormStep({ d, onSave, busy, back }) {
  const [f, setF] = useState({ name: d.name || '', email: d.email || '', phone: d.phone || '', location: d.location || '', headline: d.headline || '',
    summary: d.summary || '', total_experience_years: d.total_experience_years || '', current_designation: d.current_designation || '',
    current_company: d.current_company || '', current_ctc_lpa: d.current_ctc_lpa || '', notice_period_days: d.notice_period_days || 30,
    education: (d.education || []).map(e => `${e.degree || ''} ${e.institute || ''} ${e.year || ''}`.trim()).filter(Boolean).join('; '),
    skills: (d.skills || []).join(', ') })
  const conf = d._confidence || {}
  const low = (k) => conf[k] !== undefined && conf[k] < 0.5
  const I = (k, label, type = 'text') => <div><label>{label}{low(k) && <span className="muted"> · please check</span>}</label><input type={type} value={f[k]} onChange={e => setF({ ...f, [k]: e.target.value })} style={low(k) ? { borderColor: 'var(--warn)' } : {}} /></div>
  return <div className="card"><h2>Your profile</h2><p className="muted">Pre-filled from your resume (a Naukri-style candidate form). Fields marked "please check" had low confidence.</p>
    <div className="grid g2">{I('name', 'Full name')}{I('email', 'Email')}{I('phone', 'Mobile')}{I('location', 'Current location')}
      {I('current_designation', 'Current designation')}{I('current_company', 'Current company')}{I('total_experience_years', 'Total experience (years)', 'number')}
      {I('current_ctc_lpa', 'Current CTC (LPA)', 'number')}{I('notice_period_days', 'Notice period (days)', 'number')}{I('education', 'Education')}</div>
    {I('headline', 'Headline')}<label>Summary</label><textarea rows={3} value={f.summary} onChange={e => setF({ ...f, summary: e.target.value })} />
    <label>Skills (comma separated)</label><input value={f.skills} onChange={e => setF({ ...f, skills: e.target.value })} />
    <div className="row" style={{ marginTop: 14 }}><button className="btn sec" onClick={back}>Back</button>
      <button className="btn" disabled={busy} onClick={() => onSave({ ...f, total_experience_years: +f.total_experience_years || 0, current_ctc_lpa: +f.current_ctc_lpa || 0, notice_period_days: +f.notice_period_days || 0,
        skills: f.skills.split(',').map(s => s.trim()).filter(Boolean), education: f.education ? [{ institute: f.education }] : [] })}>Save and continue</button></div></div>
}

function PrefsStep({ pr, d, onSave, busy, back }) {
  const L = (s) => s.split(',').map(x => x.trim()).filter(Boolean)
  const [f, setF] = useState({ job_types: (pr.job_types || ['full-time']).join(', '), designations: (pr.designations || []).join(', '),
    companies: (pr.companies || []).join(', '), exclude_companies: (pr.exclude_companies || []).join(', '),
    skills: (pr.skills || d.skills || []).join(', '), experience_years: pr.experience_years || d.total_experience_years || '', salary_min_lpa: pr.salary_min_lpa || '',
    salary_max_lpa: pr.salary_max_lpa || '', locations: (pr.locations || []).join(', '), work_modes: pr.work_modes || ['remote', 'hybrid'], relocate: !!pr.relocate })
  const [sug, setSug] = useState(null)
  const [filled, setFilled] = useState([])
  useEffect(() => {
    get('/api/profile/suggest-targets').then(sg => {
      setSug(sg)
      const upd = {}, done = []
      if (!pr.designations?.length && sg.designations?.length) { upd.designations = sg.designations.join(', '); done.push('designations') }
      if (!pr.locations?.length && sg.locations?.length) { upd.locations = sg.locations.join(', '); done.push('locations') }
      if (!pr.companies?.length && sg.companies?.length) { upd.companies = sg.companies.join(', '); done.push('companies') }
      if (!pr.exclude_companies?.length && sg.exclude_companies?.length) { upd.exclude_companies = sg.exclude_companies.join(', '); done.push('exclude_companies') }
      if (!pr.salary_min_lpa && sg.salary_min_lpa) { upd.salary_min_lpa = sg.salary_min_lpa; done.push('salary_min_lpa') }
      if (!pr.salary_max_lpa && sg.salary_max_lpa) { upd.salary_max_lpa = sg.salary_max_lpa; done.push('salary_max_lpa') }
      if (!pr.experience_years && sg.experience_years) { upd.experience_years = sg.experience_years; done.push('experience_years') }
      if (done.length) { setF(x => ({ ...x, ...upd })); setFilled(done) }
    }).catch(() => {})
  }, [])
  const tog = (m) => setF({ ...f, work_modes: f.work_modes.includes(m) ? f.work_modes.filter(x => x !== m) : [...f.work_modes, m] })
  const hint = (k) => filled.includes(k) ? <span className="muted"> · suggested from your resume</span> : null
  const st = (k) => filled.includes(k) ? { borderColor: 'var(--acc)' } : {}
  return <div className="card"><h2>Target job</h2>
    <p className="muted">Where you want to go next. Fields outlined in green were pre-filled from your resume{sug?.by === 'claude' ? ' by the AI assistant' : ''}; change anything.</p>
    <div className="grid g2">
      <div><label>Preferred title / designation (comma separated){hint('designations')}</label><input style={st('designations')} value={f.designations} onChange={e => setF({ ...f, designations: e.target.value })} placeholder="CTO, Head of Engineering" /></div>
      <div><label>Preferred location(s){hint('locations')}</label><input style={st('locations')} value={f.locations} onChange={e => setF({ ...f, locations: e.target.value })} placeholder="New Delhi, Bengaluru, Remote" /></div>
      <div><label>Preferred companies (optional){hint('companies')}</label><input style={st('companies')} value={f.companies} onChange={e => setF({ ...f, companies: e.target.value })} placeholder="Companies you would love to join" /></div>
      <div><label>Companies to skip (e.g. current employer){hint('exclude_companies')}</label><input style={st('exclude_companies')} value={f.exclude_companies} onChange={e => setF({ ...f, exclude_companies: e.target.value })} /></div>
      <div><label>Expected compensation, CTC in LPA{hint('salary_min_lpa')}</label><div className="row"><input style={st('salary_min_lpa')} type="number" placeholder="min" value={f.salary_min_lpa} onChange={e => setF({ ...f, salary_min_lpa: e.target.value })} /><input style={st('salary_max_lpa')} type="number" placeholder="max" value={f.salary_max_lpa} onChange={e => setF({ ...f, salary_max_lpa: e.target.value })} /></div></div>
      <div><label>Experience to present (years){hint('experience_years')}</label><input style={st('experience_years')} type="number" value={f.experience_years} onChange={e => setF({ ...f, experience_years: e.target.value })} /></div>
      <div><label>Job types</label><input value={f.job_types} onChange={e => setF({ ...f, job_types: e.target.value })} placeholder="full-time, contract" /></div>
      <div><label>Work mode</label><div className="row">{WORK.map(m => <label key={m} className="row" style={{ margin: 0 }}><input type="checkbox" style={{ width: 'auto' }} checked={f.work_modes.includes(m)} onChange={() => tog(m)} />{m === 'wfo' ? 'office (WFO)' : m}</label>)}
        <label className="row" style={{ margin: 0 }}><input type="checkbox" style={{ width: 'auto' }} checked={f.relocate} onChange={e => setF({ ...f, relocate: e.target.checked })} />open to relocate</label></div></div>
    </div>
    <label>Skills you have (used for matching)</label><input value={f.skills} onChange={e => setF({ ...f, skills: e.target.value })} />
    <div className="row" style={{ marginTop: 14 }}><button className="btn sec" onClick={back}>Back</button>
      <button className="btn" disabled={busy} onClick={() => onSave({ job_types: L(f.job_types), designations: L(f.designations), companies: L(f.companies), exclude_companies: L(f.exclude_companies),
        skills: L(f.skills).map(s => s.toLowerCase()), experience_years: +f.experience_years || 0, salary_min_lpa: +f.salary_min_lpa || 0, salary_max_lpa: +f.salary_max_lpa || 0,
        locations: L(f.locations), work_modes: f.work_modes, relocate: f.relocate })}>Save and continue</button></div></div>
}

function JDStep({ jds, onSave, busy, back }) {
  const { toast } = useContext(Ctx)
  const blank = () => ({ mode: 'url', url: '', text: '', company: '', title: '', compensation: '', location: '', source: '', fetched_at: '', cache_key: '' })
  const [list, setList] = useState(jds?.length ? jds.map(j => ({ ...blank(), ...j, mode: j.url && !j.text ? 'url' : (j.url ? 'url' : 'text') })) : [blank()])
  const [fetching, setFetching] = useState(-1)
  const [err, setErr] = useState('')
  const up = (i, k, v) => setList(list.map((j, idx) => idx === i ? { ...j, [k]: v } : j))
  const fetchJD = async (i) => {
    const j = list[i]; if (!j.url) return
    setFetching(i); setErr('')
    try {
      const r = await post('/api/profile/jd-fetch', { url: j.url })
      setList(list.map((x, idx) => idx === i ? { ...x, text: r.text, title: x.title || r.title || '', company: x.company || r.company || '', source: r.source, fetched_at: r.fetched_at, cache_key: r.cache_key } : x))
      toast(`Pulled ${r.chars.toLocaleString('en-IN')} characters${r.source === 'url-cache' ? ' (from cache)' : ''}`)
    } catch (x) { setErr(x.message) } finally { setFetching(-1) }
  }
  return <div className="card"><h2>2–3 target job descriptions</h2><p className="muted">Give the link to a JD and we pull the text for you, or paste the text. Matching and tailoring are anchored on these. Company, title, compensation and location are optional.</p>
    {err && <div className="alert">{err}</div>}
    {list.map((j, i) => <div key={i} className="card" style={{ margin: '10px 0' }}>
      <div className="row" style={{ marginBottom: 6 }}><b>JD {i + 1}</b>
        <label className="row" style={{ margin: 0 }}><input type="radio" style={{ width: 'auto' }} checked={j.mode === 'url'} onChange={() => up(i, 'mode', 'url')} />Provide the URL</label>
        <label className="row" style={{ margin: 0 }}><input type="radio" style={{ width: 'auto' }} checked={j.mode === 'text'} onChange={() => up(i, 'mode', 'text')} />Paste the complete JD text</label></div>
      {j.mode === 'url' ? <div>
        <label>JD link</label><div className="row"><input value={j.url} onChange={e => up(i, 'url', e.target.value)} placeholder="https://..." />
          <button className="btn sec" disabled={fetching === i || !j.url} onClick={() => fetchJD(i)}>{fetching === i ? 'Pulling…' : (j.text ? 'Pull again' : 'Pull JD')}</button></div>
        {j.text && <div className="ok small" style={{ marginTop: 8 }}>Saved {j.text.length.toLocaleString('en-IN')} characters{j.fetched_at ? ` · fetched ${new Date(j.fetched_at).toLocaleString('en-IN')}` : ''}. <details><summary>Preview</summary><div className="log" style={{ maxHeight: 160 }}>{j.text.slice(0, 1500)}{j.text.length > 1500 ? '…' : ''}</div></details></div>}
        {!j.text && <p className="small muted" style={{ margin: '6px 0 0' }}>If we cannot read the page (sign-in or JavaScript-only sites), switch to pasting the text. We will also try to pull it when you save.</p>}
      </div> : <div><label>Job description</label><textarea rows={5} value={j.text} onChange={e => up(i, 'text', e.target.value)} placeholder="Paste the complete JD here" /></div>}
      <div className="grid g4" style={{ marginTop: 6 }}>
        <div><label>Company (optional)</label><input value={j.company} onChange={e => up(i, 'company', e.target.value)} /></div>
        <div><label>Title (optional)</label><input value={j.title} onChange={e => up(i, 'title', e.target.value)} /></div>
        <div><label>Compensation (optional)</label><input value={j.compensation} onChange={e => up(i, 'compensation', e.target.value)} placeholder="e.g. 60-80 LPA" /></div>
        <div><label>Location (optional)</label><input value={j.location} onChange={e => up(i, 'location', e.target.value)} /></div>
      </div></div>)}
    <div className="row">{list.length < 3 && <button className="btn sec" onClick={() => setList([...list, blank()])}>Add another</button>}
      {list.length > 1 && <button className="btn sec" onClick={() => setList(list.slice(0, -1))}>Remove last</button>}</div>
    <div className="row" style={{ marginTop: 14 }}><button className="btn sec" onClick={back}>Back</button><button className="btn" disabled={busy} onClick={() => onSave(list.map(({ mode, ...j }) => j))}>Save and continue</button></div></div>
}

function NotifyStep({ nf, email, onSave, busy, back }) {
  const [f, setF] = useState({ email: nf?.email || email, whatsapp: nf?.whatsapp || '', email_consent: nf?.email_consent ?? true, whatsapp_consent: nf?.whatsapp_consent ?? false })
  return <div className="card"><h2>Where should we reach you when a human is needed?</h2>
    <div className="grid g2"><div><label>Email</label><input value={f.email} onChange={e => setF({ ...f, email: e.target.value })} /></div>
      <div><label>WhatsApp number (with country code)</label><input value={f.whatsapp} onChange={e => setF({ ...f, whatsapp: e.target.value })} placeholder="+91 98xxxxxxxx" /></div></div>
    <label className="row" style={{ marginTop: 12 }}><input type="checkbox" style={{ width: 'auto' }} checked={f.email_consent} onChange={e => setF({ ...f, email_consent: e.target.checked })} />I agree to receive email alerts about my applications and when my help is needed.</label>
    <label className="row"><input type="checkbox" style={{ width: 'auto' }} checked={f.whatsapp_consent} onChange={e => setF({ ...f, whatsapp_consent: e.target.checked })} />I give permission to send WhatsApp messages to this number for the same purpose. (You can withdraw this any time in settings.)</label>
    <p className="small muted">Consent and its time are recorded, as required under India's DPDP Act. In-app alerts are always on.</p>
    <div className="row" style={{ marginTop: 14 }}><button className="btn sec" onClick={back}>Back</button><button className="btn" disabled={busy} onClick={() => onSave(f)}>Save and continue</button></div></div>
}

function ExtensionStep({ onDone, back }) {
  const { toast } = useContext(Ctx)
  const [code, setCode] = useState(null)
  const [devices, setDevices] = useState([])
  const newCode = async () => setCode(await post('/api/ext/pair-code'))
  useEffect(() => { newCode(); const poll = async () => setDevices(await get('/api/ext/devices')); poll(); const t = setInterval(poll, 3000); return () => clearInterval(t) }, [])
  const paired = devices.length > 0
  return <div className="card"><h2>Install the AutoJopps Chrome extension</h2>
    <p className="muted">The extension does the applying inside <b>your own Chrome</b>, where you are already signed in to Naukri, Indeed and other portals (with Google or otherwise). AutoJopps never sees or stores your portal passwords. When a human is needed (OTP, a check, an unusual question) the extension asks you right there in the tab.</p>
    <div className="grid g2">
      <div className="card"><h3>1. Install</h3><ol className="small"><li>Open <span className="mono">chrome://extensions</span> and turn on <b>Developer mode</b> (top right).</li><li>Click <b>Load unpacked</b> and choose the <span className="mono">chrome-extension</span> folder (Chrome Web Store listing coming soon).</li><li>Pin AutoJopps from the puzzle-piece menu.</li></ol></div>
      <div className="card"><h3>2. Pair with this account</h3><p className="small muted">Open the extension popup, paste this code and press Pair. Codes expire in 10 minutes.</p>
        {code && <div className="row"><div id="pair-code" className="mono" style={{ fontSize: 28, letterSpacing: 6, fontWeight: 600 }}>{code.code}</div><button className="btn sm sec" onClick={newCode}>New code</button></div>}
        <p className="small muted">API address for the popup: <span className="mono">{location.origin}</span></p></div>
    </div>
    {paired ? <div className="ok">Paired: {devices.map(d => `${d.name} (${d.online ? 'online' : 'offline'}, v${d.version || '?'})`).join(', ')}. Ready to go.</div>
      : <div className="alert">Waiting for the extension to pair… (this updates automatically)</div>}
    <div className="row" style={{ marginTop: 14 }}><button className="btn sec" onClick={back}>Back</button><button className="btn" onClick={onDone}>{paired ? 'Continue' : 'Skip for now (pair later from Settings)'}</button></div></div>
}
