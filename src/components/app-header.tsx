import { useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { LogOut, Settings } from "lucide-react";
import type { ReactNode } from "react";
import { Brand } from "@/components/brand";
import { Button } from "@/components/ui/button";
import { signOut } from "@/lib/sign-out";

export function AppHeader({ children }: { children?: ReactNode }) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  return (
    <header className="flex h-14 items-center justify-between gap-2 border-b bg-card px-4 sm:px-6">
      <Link to="/sessions" aria-label="Snag, all sessions" className="flex">
        <Brand compact={children !== undefined} />
      </Link>
      <div className="flex items-center gap-1 sm:gap-2">
        {children}
        <Button asChild variant="ghost" size="icon-sm">
          <Link to="/settings" aria-label="Settings" title="Settings">
            <Settings />
          </Link>
        </Button>
        <Button
          variant="ghost"
          size="sm"
          className="max-sm:px-2"
          onClick={async () => {
            await signOut(queryClient);
            await navigate({ to: "/auth", replace: true });
          }}
        >
          <LogOut className="sm:hidden" />
          <span className="max-sm:sr-only">Sign out</span>
        </Button>
      </div>
    </header>
  );
}
