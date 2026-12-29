import { cloneElement, type FocusEvent, type ReactElement } from "react";
import { Tooltip as Tippy } from "react-tippy";

type TooltipProps = {
  content: string;
  children: ReactElement<{
    onFocus?: (event: FocusEvent) => void;
    onBlur?: (event: FocusEvent) => void;
  }>;
};

/** Tippy listens on an element around the button, which focus events do not reach. */
const pass = (event: FocusEvent, type: "focus" | "mouseleave") =>
  event.currentTarget.parentElement?.dispatchEvent(new Event(type));

export const Tooltip = ({ content, children }: TooltipProps) => {
  return (
    <Tippy
      title={content}
      position="top"
      trigger="mouseenter focus"
      arrow
      animation="shift"
      duration={150}
      distance={8}
    >
      {cloneElement(children, {
        onFocus: (event) => {
          if (event.currentTarget.matches(":focus-visible")) pass(event, "focus");
        },
        onBlur: (event) => pass(event, "mouseleave"),
      })}
    </Tippy>
  );
};
