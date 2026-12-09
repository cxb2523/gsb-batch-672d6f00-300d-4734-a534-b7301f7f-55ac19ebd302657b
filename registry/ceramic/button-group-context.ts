import { createContext } from "react";

export type TextSize = "xs" | "sm" | "default" | "lg";
export type GroupDefaults = { disabled?: boolean; size?: TextSize };
export const ButtonGroupContext = createContext<GroupDefaults>({});
