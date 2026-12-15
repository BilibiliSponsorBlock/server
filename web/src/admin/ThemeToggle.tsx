import { useEffect, useLayoutEffect, useState } from "react";
import { Moon, Sun } from "lucide-react";
import { Button } from "@/components/ui/button";

const storageKey = "bsb-admin-theme";
const system = window.matchMedia("(prefers-color-scheme: dark)");
type Theme = "light" | "dark";
let sessionChoice: Theme | null = null;

function readChoice(): Theme | null {
  try {
    const saved = localStorage.getItem(storageKey);
    return saved === "dark" || saved === "light" ? saved : null;
  } catch {
    return sessionChoice;
  }
}

export function ThemeToggle() {
  const [choice, setChoice] = useState(readChoice);
  const [systemDark, setSystemDark] = useState(system.matches);
  const dark = choice ? choice === "dark" : systemDark;
  const label = `切换为${dark ? "浅色" : "深色"}主题`;

  useLayoutEffect(() => {
    document.documentElement.classList.toggle("dark", dark);
  }, [dark]);

  useEffect(() => {
    const onSystemChange = () => setSystemDark(system.matches);
    const onStorage = (event: StorageEvent) => {
      if (event.key === storageKey || event.key === null) setChoice(readChoice());
    };
    system.addEventListener("change", onSystemChange);
    window.addEventListener("storage", onStorage);
    return () => {
      system.removeEventListener("change", onSystemChange);
      window.removeEventListener("storage", onStorage);
    };
  }, []);

  function toggle() {
    const next = dark ? "light" : "dark";
    setChoice(next);
    try {
      localStorage.setItem(storageKey, next);
    } catch {
      // Preserve the choice through login even if storage is unavailable.
      sessionChoice = next;
    }
  }

  return <Button type="button" variant="ghost" size="icon" className="size-9 shrink-0 text-muted-foreground"
    aria-label={label} title={label} onClick={toggle}>
    {dark ? <Sun aria-hidden /> : <Moon aria-hidden />}
  </Button>;
}
