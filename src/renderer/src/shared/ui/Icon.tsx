const paths = {
  shield: 'M12 3 4 6v6q0 6 8 10 8-4 8-10V6zM9 12l2 2 4-5',
  folder: 'M3 7V5a2 2 0 0 1 2-2h5l2 3h7a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Zm0 2h18',
  tasks: 'M5 4h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2h-9l-5 3v-3a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2Zm3 5h8m-8 4h5',
  person: 'M16 8a4 4 0 1 1-8 0 4 4 0 0 1 8 0Zm-12 13c0-9 16-9 16 0',
  team: 'M10 12a4 4 0 1 0 0-8 4 4 0 1 0 0 8Zm-8 8c0-7 16-7 16 0M17 5a3.5 3.5 0 0 1 0 6.8M19 15.5q3 1.2 3 4.5',
  bot: 'M6 7h12a3 3 0 0 1 3 3v7a3 3 0 0 1-3 3H6a3 3 0 0 1-3-3v-7a3 3 0 0 1 3-3Zm6 0V3m-1 0h2M8.5 12v3m7-3v3',
  grid: 'M4 4h6v6H4zM4 14h6v6H4zM14 14h6v6h-6zM14 7h6m-3-3v6',
  model: 'M12 2 3 7v10l9 5 9-5V7L12 2Zm-9 5 9 5 9-5M12 12v10M7.5 4.5l9 5',
  settings: 'M3 7h5m4 0h9M3 17h9m4 0h5M8 7a2 2 0 1 0 4 0 2 2 0 1 0-4 0Zm4 10a2 2 0 1 0 4 0 2 2 0 1 0-4 0Z',
  chevron: 'm9 5 7 7-7 7',
  check: 'm5 12 5 5L20 7',
  plus: 'M5 12h14M12 5v14',
  search: 'M18 10.5a7.5 7.5 0 1 1-15 0 7.5 7.5 0 1 1 15 0Zm-2 5.5 5 5',
  pin: 'M14 3l7 7-3 1-4 4-1 4-8-8 4-1 4-4 1-3ZM3 21l6-6',
  edit: 'M4 20l4-1L21 6l-3-3L5 16l-1 4Zm11-14 3 3m-6 11h8',
  trash: 'M4 6h16m-11 0V3h6v3M6 6l1 15h10l1-15m-8 4v7m4-7v7',
  sidebar: 'M5 4h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2Zm4 0v16',
  more: 'M5 12h.2m6.8 0h.2m6.8 0h.2M6 12a1 1 0 1 1-2 0 1 1 0 0 1 2 0m7 0a1 1 0 1 1-2 0 1 1 0 0 1 2 0m7 0a1 1 0 1 1-2 0 1 1 0 0 1 2 0',
  file: 'M5 3h9l5 5v13H5zM14 3v6h5M9 13h6m-6 4h4',
  photo: 'M5 4h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2Zm-2 13 5-5 4 4 4-5 5 6M10 9a1.5 1.5 0 1 1-3 0 1.5 1.5 0 0 1 3 0',
  panel: 'M5 4h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2Zm10 0v16',
  up: 'M12 20V4m-7 7 7-7 7 7',
  next: 'M5 12h14m-6-6 6 6-6 6',
  arrow: 'M6 18 18 6M7 6h11v11',
  close: 'm6 6 12 12M6 18 18 6',
  activity: 'M2 12h5l3-8 4 16 3-8h5',
  cost: 'M4 5h15a2 2 0 0 1 2 2v12H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h12m4 7h-5a2 2 0 0 0 0 4h5',
  plan: 'M10 6h11M10 12h11M10 18h11M3 6l1 1 2-2m-3 7 1 1 2-2m-3 7 1 1 2-2',
  craft: 'M8 7l-5 5 5 5m8-10 5 5-5 5M14 4l-4 16'
};

export type IconName = keyof typeof paths;

export function Icon({ name, size = 18 }: { name: IconName; size?: number }) {
  return (
    <svg aria-hidden="true" width={size} height={size} viewBox="0 0 24 24" fill="none"
      stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
      <path d={paths[name]} />
    </svg>
  );
}

export function MiracleMark({ size = 36 }: { size?: number }) {
  return (
    <svg aria-hidden="true" width={size} height={size} viewBox="0 0 40 40" fill="none">
      <path d="M3 31V12l8-5 9 14v12L11 19v8z" fill="#306EEF" />
      <path d="M20 21 29 7l8 5-17 21z" fill="#16B6AB" />
      <path d="M29 22 37 12v19l-8-4z" fill="#4C8FFF" />
      <path d="m11 7 9 14-5 4-4-6z" fill="#2453C9" />
    </svg>
  );
}
