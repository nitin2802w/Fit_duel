const icons: Record<string,string> = {
 rooms:'<path fill="#9ad25a" stroke="#9ad25a" d="M3 19v-2a6 5 0 0 1 12 0v2Z"/><circle cx="9" cy="7" r="3.5" fill="#9ad25a" stroke="#9ad25a"/><path stroke="#8bccff" stroke-width="2.7" d="M16 4a3 3 0 0 1 0 6m2 3q4 1 3 6h-3"/>',
 duel:'<path stroke="#9ad25a" stroke-width="3" d="m3 3 16 16m-5 1 6-6"/><path stroke="#81c7ff" stroke-width="3" d="M21 3 5 19m5 1-6-6"/>',
 guest:'<circle cx="12" cy="8" r="4"/><path d="M4 21v-2a8 6 0 0 1 16 0v2Z"/>',
 side:'<circle cx="18" cy="6" r="2.5"/><path d="M3 18 7 15 14 9 16 18M12 18h7"/>',
 front:'<circle cx="12" cy="6" r="3"/><path d="M3 19h4m10 0h4M5 19V10l4-1m6 0 4 1v9M9 14h6"/>',
 logo:'<g stroke="none" fill="#94cc55"><path d="M1 21 8 3h16l-2 5H12l-1 3h8l-2 5H9l-2 5Z"/><path fill="white" d="M11 18h5l-1 3h-5Z"/></g>',
 bolt:'<path fill="#ffcd46" stroke="#ee9c2b" d="m14 2-11 12h8l-1 8L21 9h-9Z"/>',
 bars:'<path stroke-width="5" stroke="#60adea" d="M5 19v-6"/><path stroke-width="5" stroke="#8fc94f" d="M12 19V4"/><path stroke-width="5" stroke="#ffc459" d="M19 19V9"/>',
 book:'<path fill="#72b8f1" stroke="#488dcb" d="M3 3q6 0 9 3 3-3 9-3v16q-6 0-9 3-3-3-9-3Z"/><path stroke="white" d="M12 6v14M6 8l3 1m6 0 3-1"/>',
 gear:'<circle cx="12" cy="12" r="7" stroke-width="4"/><circle cx="12" cy="12" r="2" fill="currentColor"/><path stroke-width="3" d="M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1 1m12 12 1 1M5 19l1-1M18 6l1-1"/>',
 collapse:'<rect x="2" y="4" width="20" height="16" rx="2"/><path d="M9 4v16m8-11-3 3 3 3"/>',
 sound:'<path fill="currentColor" d="M3 9h4l5-5v16l-5-5H3Z"/><path d="M16 8q4 4 0 8M19 5q7 7 0 14"/>',
 expand:'<path d="M3 9V3h6m6 0h6v6M3 15v6h6m6 0h6v-6"/>',
 camera:'<rect x="2" y="6" width="14" height="12" rx="2"/><path d="m16 10 6-4v12l-6-4"/>',
 mirror:'<path d="M12 3v18M8 6 2 18h6ZM16 6l6 12h-6Z"/>',
 info:'<circle cx="12" cy="12" r="10"/><path d="M12 11v6m0-10v.2"/>',
 arrow:'<path d="m9 5 7 7-7 7"/>',
 play:'<path fill="currentColor" d="m5 3 15 9-15 9Z"/>',
 history:'<path d="M3 11a9 9 0 1 1 2 7M3 5v6h6m3-4v6l4 2"/>',
 infinity:'<path stroke="#9ed85d" stroke-width="3" d="M12 12C0-6-2 30 12 12S24 30 12 12Z"/>',
 target:'<circle cx="11" cy="13" r="9" fill="#faf3e9" stroke="#fb765b"/><circle cx="11" cy="13" r="5" stroke="#fb765b"/><path stroke="#ee5439" d="M11 13 21 3m-4 4V3l3-2v3h3l-3 3Z"/>',
 timer:'<path stroke="#b6d6eb" stroke-width="3" d="M10 2h4m-2 0v3m6 2 2-2"/><circle cx="12" cy="14" r="8.5" fill="#305778" stroke="#76bffc"/><path stroke="white" d="M12 9v5l3 2"/>',
 lock:'<rect x="5" y="10" width="14" height="11" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3"/>',
 close:'<path d="M5 5l14 14M5 19 19 5"/>'
};
document.querySelectorAll<HTMLElement>("[data-icon]").forEach(icon => {
  icon.innerHTML = '<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' + icons[icon.dataset.icon!] + '</svg>';
});
