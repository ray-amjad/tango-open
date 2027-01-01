import { CloseIcon } from "./Icons";

/** Shared title and close action for sheets. */
export function SheetHead({ title, onClose }: { title: string; onClose: () => void }) {
  return (
    <div className="sheet-head">
      <h2>{title}</h2>
      <button type="button" className="liconbtn" onClick={onClose} aria-label="Close">
        <CloseIcon />
      </button>
    </div>
  );
}
