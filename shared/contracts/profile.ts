import type {
  ConfigValidationError,
  ModelRole,
} from "../config/yaml-schema/browser";

export interface PackageSlug {
  ownerSlug: string;
  packageSlug: string;
}

export interface FullSlug extends PackageSlug {
  versionSlug: string;
}

export interface ProfileDescription {
  fullSlug: FullSlug;
  title: string;
  id: string;
  iconUrl: string;
  errors: ConfigValidationError[] | undefined;
  uri: string;
  rawYaml?: string;
}

export type GlobalContextModelSelections = Partial<
  Record<ModelRole, string | null>
>;
