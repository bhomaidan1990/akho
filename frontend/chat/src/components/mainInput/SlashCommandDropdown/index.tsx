import { ChatBubbleLeftIcon, PlusIcon } from "@heroicons/react/24/outline";
import {
  forwardRef,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
} from "react";
import styled from "styled-components";
import {
  defaultBorderRadius,
  vscForeground,
  vscListActiveBackground,
  vscListActiveForeground,
  vscQuickInputBackground,
} from "../..";
import SafeImg from "../../SafeImg";
import { fontSize } from "../../../util";
import { NAMED_ICONS } from "../icons";
import type { ComboBoxItem } from "../types";

/**
 * Icon for a dropdown item or an old session context item. Named
 * icons cover legacy history entries (for example a stored file or
 * diff item) so old sessions keep rendering after provider removal.
 */
export function getIconFromDropdownItem(id: string | undefined) {
  return id ? (NAMED_ICONS[id] ?? ChatBubbleLeftIcon) : ChatBubbleLeftIcon;
}

function DropdownIcon(props: { className?: string; item: ComboBoxItem }) {
  if (props.item.type === "action") {
    return <PlusIcon className={props.className + " h-3 w-3"} />;
  }
  const IconComponent = getIconFromDropdownItem(props.item.id);
  const fallbackIcon = (
    <IconComponent
      className={`${props.className} flex-shrink-0`}
      height="1.2em"
      width="1.2em"
    />
  );
  if (!props.item.icon) {
    return fallbackIcon;
  }
  return (
    <SafeImg
      className="flex-shrink-0 pr-2"
      src={props.item.icon}
      height="18em"
      width="18em"
      fallback={fallbackIcon}
    />
  );
}

const ItemsDiv = styled.div`
  border-radius: ${defaultBorderRadius};
  box-shadow:
    0 0 0 1px rgba(0, 0, 0, 0.05),
    0px 10px 20px rgba(0, 0, 0, 0.1);
  font-size: ${fontSize(-2)};
  overflow-x: hidden;
  overflow-y: auto;
  max-height: min(330px, 40vh);
  padding: 0.2rem;
  position: relative;
  background-color: ${vscQuickInputBackground};
`;

const ItemDiv = styled.div`
  background: transparent;
  border: 1px solid transparent;
  border-radius: 0.4rem;
  display: block;
  margin: 0;
  padding: 2px 4px;
  text-align: left;
  width: 100%;
  color: ${vscForeground};
  font-size: ${fontSize(-2)};

  &.is-selected {
    background-color: ${vscListActiveBackground};
    color: ${vscListActiveForeground};
  }
`;

interface SlashCommandDropdownProps {
  items: ComboBoxItem[];
  command: (item: any) => void;
  onClose: () => void;
}

const SlashCommandDropdown = forwardRef(
  (props: SlashCommandDropdownProps, ref) => {
    const [selectedIndex, setSelectedIndex] = useState(0);
    const allItems = props.items;
    const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);

    const selectItem = (index: number) => {
      const item = allItems[index];
      if (!item) {
        return;
      }
      if (item.type === "action" && item.action) {
        item.action();
        return;
      }
      props.command({ ...item, itemType: item.type });
    };

    const upHandler = () => {
      setSelectedIndex((prev) => {
        const next = prev - 1 >= 0 ? prev - 1 : 0;
        itemRefs.current[next]?.scrollIntoView({
          behavior: "instant" as ScrollBehavior,
          block: "nearest",
        });
        return next;
      });
    };

    const downHandler = () => {
      setSelectedIndex((prev) => {
        const next = prev + 1 < allItems.length ? prev + 1 : prev;
        itemRefs.current[next]?.scrollIntoView({
          behavior: "instant" as ScrollBehavior,
          block: "nearest",
        });
        return next;
      });
    };

    useEffect(() => setSelectedIndex(0), [allItems]);
    useEffect(() => {
      itemRefs.current = itemRefs.current.slice(0, allItems.length);
    }, [allItems]);

    useImperativeHandle(ref, () => ({
      onKeyDown: ({ event }: { event: KeyboardEvent }) => {
        if (event.key === "ArrowUp") {
          upHandler();
          return true;
        }
        if (event.key === "ArrowDown") {
          downHandler();
          return true;
        }
        if (event.key === "Enter" || event.key === "Tab") {
          selectItem(selectedIndex);
          event.stopPropagation();
          event.preventDefault();
          return true;
        }
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          return true;
        }
        if (event.key === " " && allItems.length === 1) {
          selectItem(selectedIndex);
          return true;
        }
        return false;
      },
    }));

    return (
      <ItemsDiv>
        {allItems.length ? (
          allItems.map((item, index) => (
            <ItemDiv
              as="button"
              ref={(el) => {
                itemRefs.current[index] = el;
              }}
              className={`item cursor-pointer ${index === selectedIndex ? "is-selected" : ""}`}
              key={index}
              onClick={(e) => {
                e.stopPropagation();
                selectItem(index);
              }}
              onMouseEnter={() => setSelectedIndex(index)}
              data-testid="slash-command-dropdown-item"
            >
              <span className="flex w-full items-center justify-between">
                <div className="flex items-center justify-center">
                  <DropdownIcon item={item} className="mr-2" />
                  <span title={item.id} className="whitespace-nowrap">
                    {item.title}
                  </span>
                </div>
                <span className="ml-2 flex items-center overflow-hidden overflow-ellipsis whitespace-nowrap text-description">
                  {item.description}
                </span>
              </span>
            </ItemDiv>
          ))
        ) : (
          <ItemDiv className="item whitespace-nowrap">No results</ItemDiv>
        )}
      </ItemsDiv>
    );
  },
);
export default SlashCommandDropdown;
