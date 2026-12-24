import type { ReactNode } from "react";

export type IconName = "home" | "play" | "book" | "manga" | "mic" | "words" | "gauge" | "settings" | "plus" | "close" | "sync" | "help" | "grammar" | "check" | "download" | "headphones" | "bookmark" | "heart" | "playlist" | "thumbUp" | "thumbDown" | "back" | "forward" | "more" | "dots" | "hide" | "chart" | "language" | "target" | "sparkle" | "volume" | "cloud" | "chip" | "prev" | "next" | "replay" | "pause" | "playSolid" | "stop" | "send" | "star" | "starSolid" | "back15" | "ahead15" | "text";

const PATHS: Record<IconName, ReactNode> = {
  back: <path d="M20 12H4.5M11 5.5 4.5 12l6.5 6.5" />,
  forward: <path d="m9 5.5 6.5 6.5L9 18.5" />,
  more: (
    <>
      <rect x="4" y="4" width="6.5" height="6.5" rx="1.8" />
      <rect x="13.5" y="4" width="6.5" height="6.5" rx="1.8" />
      <rect x="4" y="13.5" width="6.5" height="6.5" rx="1.8" />
      <rect x="13.5" y="13.5" width="6.5" height="6.5" rx="1.8" />
    </>
  ),
  prev: <path d="M18 6.500v11L9.500 12zM6 6v12" />,
  next: <path d="M6 6.500v11l8.500-5.500zM18 6v12" />,
  replay: <path d="M5 12a7 7 0 1 0 2.300-5.200L5 9M5 4.500V9h4.500" />,
  pause: <path d="M8.500 5.500v13M15.500 5.500v13" strokeWidth={3.500} />,
  playSolid: <path d="M8 5.500v13l10.500-6.500z" fill="currentColor" />,
  back15: (
    <>
      <path d="M5 12.500a7.250 7.250 0 1 0 2.400-5.400L5 9M5 4.500V9h4.500" />
      <text x="12.300" y="15.600" textAnchor="middle" fontSize="7.500" fontWeight="700" fill="currentColor" stroke="none">15</text>
    </>
  ),
  ahead15: (
    <>
      <path d="M19 12.500a7.250 7.250 0 1 1-2.400-5.400L19 9M19 4.500V9h-4.500" />
      <text x="11.700" y="15.600" textAnchor="middle" fontSize="7.500" fontWeight="700" fill="currentColor" stroke="none">15</text>
    </>
  ),
  text: <path d="M3 18.500 8 6l5 12.500M4.700 14.500h6.600M14.500 18.500l3.200-8 3.300 8M15.600 16h4.300" />,
  stop: <rect x="6.500" y="6.500" width="11" height="11" rx="2" fill="currentColor" stroke="none" />,
  send: <path d="M12 19V5.500M5.500 12 12 5.500l6.500 6.500" />,
  star: <path d="m12 4 2.450 5 5.500.800-4 3.900.950 5.500L12 16.600l-4.900 2.600.950-5.500-4-3.900 5.500-.800z" />,
  starSolid: <path d="m12 4 2.450 5 5.500.800-4 3.900.950 5.500L12 16.600l-4.900 2.600.950-5.500-4-3.900 5.500-.800z" fill="currentColor" />,
  dots: <path d="M12 5.5v.01M12 12v.01M12 18.5v.01" strokeWidth={3} />,
  hide: (
    <>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M6 6l12 12" />
    </>
  ),
  chart: <path d="M5 20V11M12 20V4M19 20v-6" />,
  language: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M3 12h18M12 3c2.6 2.6 3.8 5.600 3.800 9S14.600 18.400 12 21c-2.600-2.600-3.800-5.600-3.800-9S9.400 5.600 12 3z" />
    </>
  ),
  target: (
    <>
      <circle cx="12" cy="12" r="8.5" />
      <circle cx="12" cy="12" r="4" />
    </>
  ),
  sparkle: <path d="M12 3.500l2 6.500 6.500 2-6.500 2-2 6.500-2-6.500L3.500 12l6.500-2z" />,
  volume: <path d="M4 9v6h4l5 4V5L8 9zM16.500 8.500a5 5 0 0 1 0 7" />,
  cloud: <path d="M7 18.500a4 4 0 0 1-.5-7.970A5.500 5.500 0 0 1 17 9.500a4.500 4.500 0 0 1 .5 9z" />,
  chip: (
    <>
      <rect x="6" y="6" width="12" height="12" rx="2" />
      <path d="M9 3v3M15 3v3M9 18v3M15 18v3M3 9h3M3 15h3M18 9h3M18 15h3" />
    </>
  ),
  home: <path d="M3 10.5 12 3l9 7.5V21h-6v-6H9v6H3z" />,
  play: (
    <>
      <rect x="3" y="5" width="18" height="14" rx="3" />
      <path d="M10 9.5v5l4.5-2.5z" />
    </>
  ),
  book: <path d="M4 5.5C4 4.7 4.7 4 5.5 4H11v16H5.5A1.5 1.5 0 0 1 4 18.5zM20 5.5c0-.8-.7-1.5-1.5-1.5H13v16h5.5c.8 0 1.5-.7 1.5-1.5z" />,
  manga: (
    <>
      <rect x="3" y="3" width="18" height="18" rx="2" />
      <path d="M3 11h9M12 3v18M12 15h9" />
    </>
  ),
  mic: (
    <>
      <rect x="9" y="3" width="6" height="11" rx="3" />
      <path d="M5 11a7 7 0 0 0 14 0M12 18v3" />
    </>
  ),
  words: (
    <>
      <path d="M5 4h10l4 4v12H5z" />
      <path d="M9 11h6M9 15h6" />
    </>
  ),
  gauge: (
    <>
      <path d="M4 18a8 8 0 1 1 16 0" />
      <path d="m12 18 4-6" />
    </>
  ),
  settings: (
    <>
      <path d="M4 6h9M17 6h3M4 12h3M11 12h9M4 18h11M19 18h1" />
      <circle cx="15" cy="6" r="2" />
      <circle cx="9" cy="12" r="2" />
      <circle cx="17" cy="18" r="2" />
    </>
  ),
  plus: <path d="M12 5v14M5 12h14" />,
  check: <path d="m5 12.5 4.5 4.5L19 7" />,
  download: <path d="M12 4v11M7 10.5l5 5 5-5M5 19.5h14" />,
  bookmark: <path d="M7 3.5h10a1 1 0 0 1 1 1V21l-6-4.2L6 21V4.5a1 1 0 0 1 1-1z" />,
  heart: <path d="M12 20s-7.2-4.4-8.9-9C2 7.9 3.9 4.8 7.2 4.8c2 0 3.6 1.1 4.8 2.9 1.2-1.8 2.8-2.9 4.8-2.9 3.3 0 5.2 3.1 4.1 6.2-1.7 4.6-8.9 9-8.9 9z" />,
  playlist: <path d="M4 6h12M4 11h12M4 16h7M15 14.5v6l5-3z" />,
  thumbUp: (
    <>
      <rect x="3.5" y="10.5" width="4" height="9.5" rx="1" />
      <path d="M7.5 10.5 11 3.8c1.4 0 2.4 1.2 2.1 2.6l-.7 3.1h5.3a2 2 0 0 1 2 2.4l-1.3 6.5a2 2 0 0 1-2 1.6H7.5z" />
    </>
  ),
  thumbDown: (
    <g transform="rotate(180 12 12)">
      <rect x="3.5" y="10.5" width="4" height="9.5" rx="1" />
      <path d="M7.5 10.5 11 3.8c1.4 0 2.4 1.2 2.1 2.6l-.7 3.1h5.3a2 2 0 0 1 2 2.4l-1.3 6.5a2 2 0 0 1-2 1.6H7.5z" />
    </g>
  ),
  headphones: <path d="M4 15v-3a8 8 0 0 1 16 0v3M4 15a2 2 0 0 1 2-2h1v7H6a2 2 0 0 1-2-2zM20 15a2 2 0 0 0-2-2h-1v7h1a2 2 0 0 0 2-2z" />,
  close: <path d="M6 6l12 12M18 6 6 18" />,
  sync: <path d="M20 11a8 8 0 0 0-14.3-4.3L4 8M4 4v4h4M4 13a8 8 0 0 0 14.3 4.3L20 16M20 20v-4h-4" />,
  grammar: <path d="M4 19 8.5 6h1L14 19M5.6 14.5h6.8M15 13.2c.7-1 1.7-1.5 2.9-1.5 1.8 0 2.6 1 2.6 2.7V19M20.5 15.6c-.9-.3-1.8-.4-2.6-.3-1.6.2-2.6 1-2.6 2.1 0 1 .8 1.7 2 1.7 1.4 0 2.6-.8 3.2-2" />,
  help: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M9.6 9.3a2.5 2.5 0 1 1 3.6 2.3c-.7.4-1.2 1-1.2 1.8v.4M12 17.2v.1" />
    </>
  ),
};

export function Icon({ name, size = 22, className }: { name: IconName; size?: number; className?: string }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.7}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
    >
      {PATHS[name]}
    </svg>
  );
}
