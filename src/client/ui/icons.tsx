const base = {
  width: 20,
  height: 20,
  viewBox: "0 0 24 24",
  fill: "none",
  stroke: "currentColor",
  strokeWidth: 2,
  strokeLinecap: "round" as const,
  strokeLinejoin: "round" as const,
  "aria-hidden": true,
};

export function PhoneIcon() {
  return (
    <svg {...base}>
      <path d="M5 4h4l2 5-2.5 1.5a11 11 0 0 0 5 5L15 13l5 2v4a2 2 0 0 1-2 2A16 16 0 0 1 3 6a2 2 0 0 1 2-2" />
    </svg>
  );
}

export function EndCallIcon() {
  return (
    <svg {...base}>
      <path d="M3 14.5c4.9-4.7 13.1-4.7 18 0l-2.2 2.3-3.3-1.4v-2.6a10 10 0 0 0-7 0v2.6l-3.3 1.4z" />
    </svg>
  );
}

export function KeyboardIcon() {
  return (
    <svg {...base}>
      <rect x="2.5" y="6" width="19" height="12" rx="2" />
      <path d="M6.5 10h.01M10 10h.01M14 10h.01M17.5 10h.01M7.5 14h9" />
    </svg>
  );
}

export function CheckIcon() {
  return (
    <svg {...base} width={16} height={16}>
      <path d="M5 12.5 10 17 19 7.5" />
    </svg>
  );
}

export function AlertIcon() {
  return (
    <svg {...base} width={16} height={16}>
      <path d="M12 8v5M12 16.5h.01" />
      <circle cx="12" cy="12" r="9" />
    </svg>
  );
}

export function CloseIcon() {
  return (
    <svg {...base} width={18} height={18}>
      <path d="M6 6l12 12M18 6 6 18" />
    </svg>
  );
}

export function SendIcon() {
  return (
    <svg {...base} width={18} height={18}>
      <path d="M5 12h13M13 6l6 6-6 6" />
    </svg>
  );
}
