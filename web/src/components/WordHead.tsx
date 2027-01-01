import { CloseIcon } from "./Icons";

/** Shared heading for the word pop-up: reading above the word, with a close action. */
export function WordHead({ reading, word, onClose }: { reading: string; word: string; onClose: () => void }) {
  return (
    <div className="word-head">
      <button type="button" className="liconbtn wclose" onClick={onClose} aria-label="Close">
        <CloseIcon />
      </button>
      <div className="rd" lang="ja">
        {reading || " "}
      </div>
      <div className="sf" lang="ja">
        {word}
      </div>
    </div>
  );
}
