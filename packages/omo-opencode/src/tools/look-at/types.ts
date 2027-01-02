export interface LookAtArgs {
  file_path?: string
  file_paths?: string[]
  image_data?: string // base64 encoded image data (for clipboard images)
  image_data_list?: string[]
  goal: string
  provider?: string
  /** Providers (their pins) or exact `provider/model` names; every one of them looks. */
  models?: string[]
}
