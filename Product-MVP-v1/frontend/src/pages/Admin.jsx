import React, { useEffect, useState } from 'react'
import { get } from '../api.js'

export default function Admin() {
  const [s, setS] = useState(null)
  useEffect(() => { const f = () => get('/api/admin/stats').then(setS); f(); const t = setInterval(f, 4000); return () => clearInterval(t) }, [])
  if (!s) return <div>Loading…</div>
  const K = (n, l) => <div className="card kpi"><div className="n">{n}</div><div className="l">{l}</div></div>
  return <div>
    <div className="topbar"><div><h1>Admin: founder view</h1><div className="muted small">Live numbers from this instance. In production this is the operator console; customers never see it.</div></div></div>
    <div className="grid g4" style={{ marginBottom: 14 }}>{K(s.users, 'users')}{K(`${s.paid_subscriptions} + ${s.trials}`, 'paid + trial subscriptions')}{K('₹' + s.mrr_inr.toLocaleString('en-IN'), 'MRR (gross)')}{K('₹' + s.net_mrr_inr.toLocaleString('en-IN'), 'MRR net of GST + fees')}</div>
    <div className="grid g4" style={{ marginBottom: 14 }}>{K(s.submitted_total, 'applications submitted')}{K(s.cost_per_application_inr ?? '—', 'model cost per application (₹)')}{K(s.hitl_last_24h, 'human-help events, 24h')}{K(`${s.devices_online}/${s.devices}`, 'extensions online / paired')}</div>
    <div className="grid g2">
      <div className="card"><h2>Applications by state</h2><table><tbody>{Object.entries(s.applications).map(([k, v]) => <tr key={k}><td>{k}</td><td><b>{v}</b></td></tr>)}</tbody></table></div>
      <div className="card"><h2>By portal</h2><table><tbody>{Object.entries(s.submitted_by_portal || {}).map(([k, v]) => <tr key={k}><td>{k}</td><td><b>{v}</b></td></tr>)}{Object.keys(s.submitted_by_portal || {}).length === 0 && <tr><td className="muted">No submissions yet</td></tr>}</tbody></table>
        <h3 style={{ marginTop: 12 }}>Model cost</h3><table><tbody><tr><td>Model (₹)</td><td><b>{s.model_cost_inr}</b></td></tr><tr><td>Model calls</td><td><b>{s.model_calls}</b></td></tr></tbody></table>
        <h3 style={{ marginTop: 12 }}>Integration modes</h3><div>{Object.entries(s.modes).map(([k, v]) => <span key={k} className="tag">{k}: {String(v)}</span>)}</div></div>
    </div>
  </div>
}
