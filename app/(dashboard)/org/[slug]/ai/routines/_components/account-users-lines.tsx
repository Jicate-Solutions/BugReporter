/** The "who is using it" lines under one Claude account. Text only, worked out in lib/ai-engine/account-users.ts. */
export function AccountUsersLines({ inUse, lines }: { inUse: boolean; lines: string[] }) {
  return (
    <div className="space-y-1 break-words">
      {lines.map((line, i) => (
        <p key={line} className={inUse && i === 0 ? 'text-xs font-medium' : 'text-muted-foreground text-xs'}>
          {line}
        </p>
      ))}
    </div>
  );
}
