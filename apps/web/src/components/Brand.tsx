/** Small product mark used in headers. */
export function Brand({ label = 'Clinic appointments' }: { label?: string }) {
  return (
    <span className="brand">
      <svg className="brand__mark" viewBox="0 0 24 24" aria-hidden="true">
        <rect width="24" height="24" rx="6" />
        <path d="M10 6h4v4h4v4h-4v4h-4v-4H6v-4h4z" />
      </svg>
      <span className="brand__name">{label}</span>
    </span>
  );
}
