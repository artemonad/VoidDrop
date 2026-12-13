import"../chunks/xihTtKlq.js";import{$ as e,D as t,E as n,H as r,M as i,O as a,Q as o,R as s,T as c,U as l,W as u,X as d,et as f,it as p,j as m,nt as h,r as g,tt as _,y as v,z as y}from"../chunks/CY64yVoa.js";import{n as b,t as x}from"../chunks/B-37DKfr.js";var S=p({prerender:()=>!0,ssr:()=>!1}),C=a(`<div class="boundary-error-container"><div class="boundary-error-card"><h1> </h1> <p class="error-msg"> </p> <button> </button></div></div> <style>.boundary-error-container {
				display: flex;
				align-items: center;
				justify-content: center;
				min-height: 100vh;
				width: 100%;
				background: var(--bg-color, #e0e0e0);
				font-family: system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
				padding: 2rem;
				box-sizing: border-box;
			}
			.boundary-error-card {
				background: var(--bg-color, #e0e0e0);
				box-shadow: 9px 9px 16px rgba(163, 177, 198, 0.6), -9px -9px 16px rgba(255, 255, 255, 0.8);
				border-radius: 20px;
				padding: 3rem;
				text-align: center;
				max-width: 500px;
				width: 100%;
			}
			h1 {
				color: #e11d48;
				margin-bottom: 1rem;
				font-size: 1.8rem;
			}
			.error-msg {
				color: var(--text-secondary, #666);
				background: rgba(0,0,0,0.05);
				padding: 1rem;
				border-radius: 10px;
				font-family: monospace;
				word-break: break-all;
				margin-bottom: 2rem;
			}
			button {
				background: var(--bg-color, #e0e0e0);
				box-shadow: 4px 4px 8px rgba(163, 177, 198, 0.6), -4px -4px 8px rgba(255, 255, 255, 0.8);
				border: none;
				padding: 0.8rem 1.5rem;
				border-radius: 10px;
				font-weight: bold;
				color: var(--purple, #a78bfa);
				cursor: pointer;
				transition: all 0.2s ease;
			}
			button:hover {
				box-shadow: 2px 2px 4px rgba(163, 177, 198, 0.6), -2px -2px 4px rgba(255, 255, 255, 0.8);
			}
			button:active {
				box-shadow: inset 2px 2px 4px rgba(163, 177, 198, 0.6), inset -2px -2px 4px rgba(255, 255, 255, 0.8);
			}</style>`,1);function w(a,p){e(p,!0),y(()=>{document.documentElement.lang=b.currentLocale,document.title=b.t(`pageTitle`)}),g(()=>{`serviceWorker`in navigator&&!x()&&navigator.serviceWorker.getRegistration(`/`).then(e=>{if((e?.installing??e?.waiting??e?.active)?.scriptURL===new URL(`/service-worker.js`,location.origin).href)return e?.update()}).catch(e=>{console.warn(`[PWA] Service worker cleanup update failed:`,e)})});var m=t(),S=l(m);d(S,{failed:(e,t=h,a=h)=>{var o=C(),d=l(o),p=r(d),m=r(p),g=r(m,!0);_(m);var v=u(m,2),y=r(v,!0);_(v);var x=u(v,2),S=r(x,!0);_(x),_(p),_(d),f(2),s((e,t,n)=>{c(g,e),c(y,t),c(S,n)},[()=>b.t(`unexpected`),()=>t()instanceof Error?t().message:String(t()),()=>b.t(`reload`)]),i(`click`,x,()=>window.location.reload()),n(e,o)}},e=>{var r=t(),i=l(r);v(i,()=>p.children),n(e,r)}),n(a,m),o()}m([`click`]);export{w as component,S as universal};