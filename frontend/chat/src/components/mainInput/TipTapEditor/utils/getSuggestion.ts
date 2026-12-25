import { ReactRenderer } from "@tiptap/react";
import { MutableRefObject } from "react";
import tippy from "tippy.js";
import { IIdeMessenger } from "../../../../context/IdeMessenger";
import { AppDispatch } from "../../../../redux/store";
import SlashCommandDropdown from "../../SlashCommandDropdown";
import { ComboBoxItem, ComboBoxItemType } from "../../types";
import { TIPPY_DIV_ID } from "../constants";
import { SlashCommand } from "../extensions";

function getSuggestion(
  items: (props: { query: string }) => Promise<ComboBoxItem[]>,
  onClose: () => void = () => {},
  onOpen: () => void = () => {},
) {
  return {
    items,
    allowSpaces: true,
    render: () => {
      let component: any;
      let popup: any;
      let menuSize: ResizeObserver | undefined;

      const onExit = () => {
        menuSize?.disconnect();
        popup?.[0]?.destroy();
        component?.destroy();
        onClose();
      };

      return {
        onStart: (props: any) => {
          component = new ReactRenderer(SlashCommandDropdown, {
            props: { ...props, onClose: onExit },
            editor: props.editor,
          });
          if (!props.clientRect) {
            return;
          }
          const container = document.getElementById(TIPPY_DIV_ID);
          if (!container) {
            return;
          }
          popup = tippy("body", {
            getReferenceClientRect: props.clientRect,
            appendTo: () => container,
            content: component.element,
            showOnCreate: true,
            interactive: true,
            trigger: "manual",
            placement: "bottom-start",
            maxWidth: `${window.innerWidth - 24}px`,
          });
          if (typeof ResizeObserver !== "undefined") {
            menuSize = new ResizeObserver(() => {
              void popup[0]?.popperInstance?.update();
            });
            menuSize.observe(component.element);
          }
          onOpen();
        },
        onUpdate(props: any) {
          component.updateProps({ ...props });
          if (!props.clientRect) {
            return;
          }
          popup[0].setProps({ getReferenceClientRect: props.clientRect });
        },
        onKeyDown(props: any) {
          if (props.event.key === "Escape") {
            popup[0].hide();
            return true;
          }
          return component.ref?.onKeyDown(props);
        },
        onExit,
      };
    },
  };
}

export function getSlashCommandDropdownOptions(
  availableSlashCommandsRef: MutableRefObject<ComboBoxItem[]>,
  onClose: () => void,
  onOpen: () => void,
  ideMessenger: IIdeMessenger,
  dispatch: AppDispatch,
  inputId: string,
) {
  const items = async ({ query }: { query: string }) => {
    const options = [...availableSlashCommandsRef.current];
    const filteredCommands =
      query.length > 0
        ? options.filter((slashCommand) =>
            slashCommand.title.toLowerCase().startsWith(query.toLowerCase()),
          )
        : options;
    const commandItems = (filteredCommands || []).map((command) => ({
      name: command.title,
      description: command.description,
      id: command.title,
      title: command.title,
      label: command.title,
      type: (command.type ?? SlashCommand.name) as ComboBoxItemType,
      content: command.content,
      action: command.action,
    }));
    if (query.length === 0 && commandItems.length === 0) {
      commandItems.push({
        title: "Create a prompt",
        type: "action" as ComboBoxItemType,
        action: () =>
          ideMessenger.request("config/addLocalWorkspaceBlock", {
            blockType: "prompts",
          }),
        description: "",
        name: "",
        id: "",
        label: "",
        content: "",
      });
    }
    return commandItems;
  };
  return getSuggestion(items, onClose, onOpen);
}
