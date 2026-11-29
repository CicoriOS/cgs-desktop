import { avatarColor, avatarLetter } from "./avatar";

export function AccountAvatar({ name, url }: { name: string; url?: string }) {
  return url ? (
    <img className="avatar" src={url} alt="" />
  ) : (
    <span className="avatar" style={{ background: avatarColor(name) }} aria-hidden="true">
      {avatarLetter(name)}
    </span>
  );
}
