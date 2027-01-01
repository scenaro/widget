const captions: Record<string, [string,string,string]> = {
  fr: ['Réduire', 'Rouvrir', 'Fermer'], en: ['Minimize', 'Reopen', 'Close'],
  de: ['Minimieren', 'Öffnen', 'Schließen'], es: ['Minimizar', 'Abrir', 'Cerrar'],
  it: ['Riduci', 'Riapri', 'Chiudi'], nl: ['Minimaliseren', 'Heropenen', 'Sluiten'],
  pt: ['Minimizar', 'Reabrir', 'Fechar'], ar: ['تصغير', 'إعادة الفتح', 'إغلاق'],
  hi: ['छोटा करें', 'दोबारा खोलें', 'बंद करें'], ja: ['最小化', '再表示', '閉じる'],
  zh: ['最小化', '重新打开', '关闭'],
};

/** Non-modal. Keep the same frame and conversation when minimized. */
export function textPanel(frame: HTMLIFrameElement, title: string, close: () => void) {
  const language = document.documentElement.lang.toLowerCase().split(/[-_]/)[0] || 'fr';
  const [shrink, reopen, end] = captions[language] || captions.en;
  const panel = document.createElement('scenaro-chat-panel');
  panel.id = 'scenaro-panel';
  panel.setAttribute('role', 'complementary');
  panel.dataset.scenaroChrome = '1';
  panel.setAttribute('aria-label', title);
  const root = panel.attachShadow({mode:'open'});
  const style = document.createElement('style');
  style.textContent = `
    :host { all:initial!important; display:block!important; position:fixed!important; right:max(16px,env(safe-area-inset-right))!important;
      bottom:calc(max(16px,env(safe-area-inset-bottom)) + var(--scenaro-preview-bar-height,0px))!important;
      z-index:2147483646!important; font:500 15px/1.3 system-ui,sans-serif!important; color:#272432!important; direction:ltr!important; }
    section { width:min(386px,calc(100vw - 32px)); height:min(578px,calc(100dvh - 42px - var(--scenaro-preview-bar-height,0px)));
      display:grid; grid-template-rows:56px minmax(0,1fr); overflow:hidden; background:white;
      border-radius:22px; box-shadow:0 12px 54px #211d3926,0 0 0 1px #211d3914; }
    header,button { display:flex; align-items:center; }
    header { gap:4px; padding:0 10px 0 17px; border-bottom:1px solid #eeecf0; }
    b { flex:1; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; font-weight:600; }
    i { width:21px; height:21px; margin-right:6px; border-radius:50%;
      background:radial-gradient(at 25% 20%,#ffda78,transparent 58%),linear-gradient(135deg,#ffad78,#fa689c 80%); }
    button { cursor:pointer; font:inherit; justify-content:center; border:0; color:inherit;
      width:38px; height:38px; border-radius:50%; background:transparent; }
    button:hover { background:#f6f5f7; } button:focus-visible { outline:2px solid #98406b; }
    button.resume { color:white; background:#292634; width:54px; height:54px; box-shadow:0 4px 18px #25183132; }
    [hidden] {display:none!important} ::slotted(iframe) {width:100%;height:100%;display:block}
    @media(max-width:480px){ :host {right:10px!important;bottom:calc(10px + env(safe-area-inset-bottom) + var(--scenaro-preview-bar-height,0px))!important}
      section {width:calc(100vw - 20px);height:min(74dvh,560px);grid-template-rows:48px minmax(0,1fr)} }`;
  const section = document.createElement('section');
  const header = document.createElement('header');
  const name = document.createElement('b');
  name.textContent = title;
  name.dir = 'auto';
  const control = (label:string, path:string, action:()=>void) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.setAttribute('aria-label',label);
    button.title = label;
    button.innerHTML = `<svg aria-hidden="true" width="21" height="21" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="1.8"><path d="${path}"/></svg>`;
    button.onclick = action;
    return button;
  };
  const minimize = control(shrink,'M5 12h14',()=>toggle(true));
  const resume = control(reopen,'M4 4h16v13H10l-6 4Z M8 9h8 M8 12h5',()=>toggle(false));
  resume.className = 'resume';
  resume.hidden = true;
  function toggle(hidden:boolean) {
    section.hidden = hidden;
    resume.hidden = !hidden;
    (hidden ? resume : minimize).focus({preventScroll:true});
  }
  header.append(document.createElement('i'),name,minimize,control(end,'M6 6l12 12M6 18L18 6',close));
  section.append(header,document.createElement('slot'));
  root.append(style,section,resume);
  panel.addEventListener('keydown', e => { if(e.key==='Escape' && !section.hidden) toggle(true); });
  frame.title = title;
  panel.append(frame);
  return panel;
}
