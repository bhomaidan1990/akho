import {
  ExclamationTriangleIcon,
  PhotoIcon,
} from "@heroicons/react/24/outline";
import { useRef } from "react";

interface ImageAttachControlProps {
  supportsImages: boolean;
  notice: string | null;
  onImageFilesSelected?: (files: File[]) => void;
}

export function ImageAttachControl(props: ImageAttachControlProps) {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const label = props.supportsImages
    ? "Attach Image"
    : `Attach Image disabled. ${props.notice ?? "This model cannot see images."}`;
  return (
    <>
      <input
        type="file"
        multiple
        ref={fileInputRef}
        style={{ display: "none" }}
        accept=".jpg,.jpeg,.png,.gif,.svg,.webp"
        disabled={!props.supportsImages}
        aria-hidden="true"
        tabIndex={-1}
        onChange={(e) => {
          props.onImageFilesSelected?.(Array.from(e.target?.files ?? []));
          if (fileInputRef.current) {
            fileInputRef.current.value = "";
          }
        }}
      />
      <button
        type="button"
        data-testid="attach-image-button"
        aria-label={label}
        aria-disabled={!props.supportsImages}
        title={props.supportsImages ? "Attach Image" : label}
        className={
          props.supportsImages
            ? "cursor-pointer border-0 bg-transparent p-1 text-description hover:brightness-125"
            : "cursor-not-allowed border-0 bg-transparent p-1 text-description opacity-40"
        }
        onClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
          if (props.supportsImages) {
            fileInputRef.current?.click();
          }
        }}
      >
        <PhotoIcon className="h-3 w-3" aria-hidden="true" />
      </button>
    </>
  );
}

export function VisionSupportNotice({ notice }: { notice: string }) {
  return (
    <details
      data-testid="vision-support-hint"
      className="min-w-0 text-xs text-warning"
    >
      <summary className="flex cursor-pointer list-none items-center gap-1 whitespace-nowrap hover:underline">
        <ExclamationTriangleIcon
          className="h-3.5 w-3.5 shrink-0"
          aria-hidden="true"
        />
        Image support is limited
      </summary>
      <div role="status" aria-live="polite" className="mt-1">
        {notice}
      </div>
    </details>
  );
}
