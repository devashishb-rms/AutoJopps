import React, { useContext, useEffect, useState } from 'react'
import { Ctx } from '../App.jsx'
import { get, post } from '../api.js'

export default function PlanPicker({ onDone }) {
  const { user, refresh, toast } = useContext(Ctx)
  const [plans, setPlans] = useState(null)
  const [status, setStatus] = useState(null)
  const [busy, setBusy] = useState('')
  const [err, setErr] = useState('')
  const load = async () => { setPlans(await get('/api/billing/plans')); setStatus(await get('/api/billing/status')) }
  useEffect(() => { load() }, [])
  if (!plans) return <div>Loading…</div>
  const pay = async (id) => {
    setBusy(id); setErr('')
    try {
      if (id === 'free') { await post('/api/billing/start-trial'); toast('Free trial started'); await refresh(); await load(); onDone && onDone(); return }
      if (plans.mode === 'demo') { await post('/api/billing/demo-activate', { plan: id }); toast('Plan activated (demo payment)'); await refresh(); await load(); onDone && onDone(); return }
      const o = await post('/api/billing/order', { plan: id })
      await new Promise((resolve, reject) => {
        const rz = new window.Razorpay({ key: o.key_id, amount: o.amount, currency: o.currency, name: 'AutoJopps', description: o.plan.name + ' plan (monthly)', order_id: o.order_id, prefill: o.prefill,
          theme: { color: '#0E7A66' }, handler: async (resp) => { try { await post('/api/billing/verify', resp); resolve() } catch (e) { reject(e) } }, modal: { ondismiss: () => reject(new Error('payment cancelled')) } })
        rz.open()
      })
      toast('Payment verified; plan active'); await refresh(); await load(); onDone && onDone()
    } catch (x) { setErr(x.message) } finally { setBusy('') }
  }
  return <div>
    {err && <div className="alert">{err}</div>}
    <div className="grid g2">{plans.plans.map(p => {
      const cur = status?.subscription?.plan === p.id
      return <div key={p.id} className="card" style={cur ? { borderColor: 'var(--acc)' } : {}}>
        <div className="row" style={{ justifyContent: 'space-between' }}><h3>{p.name}</h3>{cur && <span className="pill submitted">current</span>}</div>
        <div className="kpi"><div className="n">{p.price_inr ? `₹${p.price_inr.toLocaleString('en-IN')}` : '₹0'}<span className="muted" style={{ fontSize: 13 }}> {p.price_inr ? '/month' : `for ${p.days} days`}</span></div></div>
        <ul className="small" style={{ paddingLeft: 18 }}><li>up to <b>{p.daily_cap}</b> applications a day</li><li>up to <b>{p.monthly_cap}</b> {p.price_inr ? 'a month' : 'in the trial'}</li><li>Naukri, Indeed India, company career sites</li><li>tailored notes, human-help alerts, tracking, proof, answer memory</li>{p.price_inr ? <li>GST included · cancel anytime · UPI and cards</li> : <li>no card needed</li>}</ul>
        <button className="btn" disabled={!!busy || (p.id === 'free' && status?.subscription)} onClick={() => pay(p.id)}>{busy === p.id ? 'Working…' : p.id === 'free' ? 'Start free trial' : cur ? 'Renew' : plans.mode === 'demo' ? 'Activate (dev mode)' : 'Pay ₹1,000 with Razorpay'}</button>
      </div>
    })}</div>
    <p className="small muted">Pro is ₹1,000 per month including 18% GST. Payment mode: <b>{plans.mode}</b>{plans.mode === 'demo' && ' (add Razorpay keys to .env for a real checkout)'}.</p>
  </div>
}
