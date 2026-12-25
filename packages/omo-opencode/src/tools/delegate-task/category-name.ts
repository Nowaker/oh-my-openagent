import { canonicalCategoryName } from "@oh-my-opencode/omo-config-core"
import type { CategoriesConfig } from "../../config/schema"
import { mergeCategories } from "../../shared/merge-categories"

/**
 * The enabled category a call means, and the enabled ones. A retired builtin name resolves to its replacement, so that
 * third-party skills and AGENTS.md text with the old name keep working; a user category of that name still wins.
 */
export function resolveCategoryName(
  requested: string,
  userCategories: CategoriesConfig | undefined,
): { readonly name: string; readonly exists: boolean; readonly enabled: readonly string[] } {
  const enabled = mergeCategories(userCategories)
  const name = enabled[requested] !== undefined ? requested : canonicalCategoryName(requested)
  return { name, exists: enabled[name] !== undefined, enabled: Object.keys(enabled) }
}
