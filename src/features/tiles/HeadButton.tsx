import { Button, type ButtonProps, cn } from "@/design/ui";

/** A button beside a page's title. On a phone only its icon shows, and its name stays for a screen reader. */
export const HeadButton = ({ children, className, ...rest }: ButtonProps) => (
  <Button className={cn("max-sm:px-3", className)} {...rest}><span className="max-sm:sr-only">{children}</span></Button>
);
