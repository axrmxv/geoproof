const symbols = {
  clock: <><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></>,
  camera: <><path d="M3 9a2 2 0 0 1 2-2h2.3l1.5-2.4h6.4L16.7 7H19a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z"/><circle cx="12" cy="13" r="4"/><path d="M18 10h.1"/></>,
  gallery: <><rect x="3" y="4" width="18" height="16" rx="4"/><circle cx="9" cy="9.5" r="1.5"/><path d="m3.8 17.5 4-4a2 2 0 0 1 2.8 0l1 1L15 11a2 2 0 0 1 2.8 0l3.2 3.2"/></>,
  settings: <><path d="m10 3 .45-1h3.1l.85 2.55 2.05.86 2.35-1.2 2.2 2.2-1.2 2.35.86 2.05 2.34.78v2.82l-2.34.78-.86 2.05 1.2 2.35-2.2 2.2-2.35-1.2-2.05.86-.85 2.55h-3.1l-.85-2.55-2.05-.86-2.35 1.2-2.2-2.2 1.2-2.35-.86-2.05L1 14.41v-2.82l2.34-.78.86-2.05L3 6.41l2.2-2.2 2.35 1.2 2.05-.86Z" transform="translate(1.2 .3) scale(.9)"/><circle cx="12" cy="12" r="3.5"/></>,
  location: <path d="M21 3 3 11l7.5 2.5L13 21Z" fill="currentColor"/>,
  pin: <><path d="M20 10c0 5-6.5 11-8 12-1.5-1-8-7-8-12a8 8 0 1 1 16 0Z"/><circle cx="12" cy="10" r="3"/></>,
  lock: <><rect x="5" y="10" width="14" height="11" rx="3"/><path d="M8 10V7a4 4 0 0 1 8 0v3m-4 5v2"/></>,
  share: <path d="M12 15V2m-5 5 5-5 5 5M8 10H6a2 2 0 0 0-2 2v7a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-7a2 2 0 0 0-2-2h-2"/>,
  download: <path d="M12 3v12m-5-5 5 5 5-5M4 16v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2"/>,
  trash: <path d="M3 6h18M9 6V3h6v3m-10 0 1 13a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2l1-13m-9 4v7m4-7v7"/>,
  add: <><rect x="3" y="3" width="18" height="18" rx="5"/><path d="M12 7v10M7 12h10"/></>,
  check: <path d="m5 12 4.5 4.5 9.5-10"/>,
  arrow: <path d="m9 6 6 6-6 6"/>,
  back: <path d="m15 6-6 6 6 6"/>,
  close: <path d="m6 6 12 12M6 18 18 6"/>,
  warning: <><path d="M10.3 4a2 2 0 0 1 3.4 0l8 14a2 2 0 0 1-1.7 3H4a2 2 0 0 1-1.7-3Z"/><path d="M12 9v4m0 4h.01"/></>,
  info: <><circle cx="12" cy="12" r="9"/><path d="M12 11v5m0-9h.01"/></>,
};

export function Icon({ name, size = 22 }: { name: keyof typeof symbols; size?: number }) {
  return (
    <svg aria-hidden="true" focusable="false" width={size} height={size} viewBox="0 0 24 24"
      fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
      {symbols[name]}
    </svg>
  );
}
