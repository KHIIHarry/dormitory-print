const clipPath =
  "M19.8 11.1l-8.6 8.6a5.1 5.1 0 0 1-7.2-7.2l9.2-9.2a3.4 3.4 0 0 1 4.8 4.8l-9.1 9.1a1.7 1.7 0 0 1-2.4-2.4l8.2-8.2";

export function PaperclipAmount({ count }: { count?: number | null }) {
  if (count == null) return null;
  return (
    <span
      className="paperclip-amount"
      role="img"
      aria-label={`每份回形针 ${count} 枚`}
    >
      <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true">
        <path
          d={clipPath}
          fill="none"
          stroke="currentColor"
          strokeWidth="1.85"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
      <span aria-hidden="true">×{count}</span>
    </span>
  );
}

export function PaperclipBox() {
  return (
    <svg className="paperclip-box" viewBox="0 0 116 78" aria-hidden="true">
      <g transform="translate(3 4) rotate(-5 54 36)" strokeLinejoin="round">
        <rect
          x="3"
          y="48"
          width="103"
          height="19"
          rx="6"
          fill="#9A6341"
          opacity=".10"
        />
        <path d="M100 12l7-6v48l-7 10-8-9z" fill="#BC805B" stroke="#AA785A" />
        <path
          d="M18 3h83a6 6 0 0 1 6 6l-9 10-12-4H10L4 12z"
          fill="#F3D3B6"
          stroke="#AA785A"
        />
        <rect
          x="3"
          y="11"
          width="97"
          height="53"
          rx="6"
          fill="#D59F7A"
          stroke="#AD7758"
        />
        <rect
          x="11"
          y="18"
          width="81"
          height="37"
          rx="4"
          fill="#FFF6E9"
          stroke="#C9916C"
        />
        <path
          d={clipPath}
          transform="translate(18 24) scale(1.02)"
          fill="none"
          stroke="#916143"
          strokeWidth="1.55"
          strokeLinecap="round"
        />
        <text x="43" y="40.5" fill="#78543E" fontSize="13" fontWeight="600">
          回形针
        </text>
        <path d="M43 45h32" stroke="#DAB194" strokeLinecap="round" />
      </g>
    </svg>
  );
}
