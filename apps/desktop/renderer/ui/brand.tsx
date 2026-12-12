// Vector mark supplied with pi-dotka (ui/src/brand.tsx).
const HEX_PATH =
  "M19.788 1.824 L29.347 7.343 C31.251 8.442 32.423 10.473 32.423 12.672 L32.423 23.709 C32.423 25.908 31.251 27.939 29.347 29.038 L19.788 34.557 C17.884 35.656 15.539 35.656 13.635 34.557 L4.076 29.038 C2.173 27.939 1 25.908 1 23.709 L1 12.672 C1 10.473 2.173 8.442 4.076 7.343 L13.635 1.824 C15.539 0.725 17.884 0.725 19.788 1.824 Z";


export function BrandLogo({ size = 22, className }: { size?: number; className?: string }) {
  return (
    <svg
      className={"brand-logo" + (className ? ` ${className}` : "")}
      width={size}
      height={size}
      viewBox="0 0 33.423 36.381"
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden="true"
    >
      <path className="brand-logo-hex" d={HEX_PATH} />
      <circle className="brand-logo-core" cx="16.712" cy="18.191" r="4.536" />
    </svg>
  );
}
