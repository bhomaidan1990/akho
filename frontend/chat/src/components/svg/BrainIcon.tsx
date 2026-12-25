export function BrainIcon({
  className,
  ...props
}: React.SVGProps<SVGSVGElement>) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeLinecap="round"
      strokeLinejoin="round"
      strokeWidth="1.7"
      aria-hidden="true"
      className={className}
      {...props}
    >
      <path d="M9.5 3A3 3 0 0 0 6.6 5.3 3.2 3.2 0 0 0 4 8.5a3.2 3.2 0 0 0 .7 2A3.3 3.3 0 0 0 4 12.5 3.3 3.3 0 0 0 6 15.6 3.4 3.4 0 0 0 9.5 21h.5V3z" />
      <path d="M14.5 3a3 3 0 0 1 2.9 2.3A3.2 3.2 0 0 1 20 8.5a3.2 3.2 0 0 1-.7 2 3.3 3.3 0 0 1 .7 2 3.3 3.3 0 0 1-2 3.1A3.4 3.4 0 0 1 14.5 21H14V3z" />
    </svg>
  );
}
