/** The "who is using it" lines under one Claude account. Text only, worked out in lib/ai-engine/account-users.ts. */
export function AccountUsersLines({
  now,
  keyTakers,
  usedFor
}: {
  now: { count: number; text: string };
  keyTakers: string;
  usedFor: string;
}) {
  return (
    <div className="space-y-1 break-words">
      <p className={now.count > 0 ? 'text-xs font-medium' : 'text-muted-foreground text-xs'}>{now.text}</p>
      <p className="text-muted-foreground text-xs">{keyTakers}</p>
      <p className="text-muted-foreground text-xs">{usedFor}</p>
    </div>
  );
}
