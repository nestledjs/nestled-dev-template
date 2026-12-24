import nx from '@nx/eslint-plugin'
import baseConfig, {
  reactHooksRuleLevels,
  reactJsxRules,
  reactVersionSettings,
  reactBrowserStorageRule,
  unusedVarsRule,
} from '../../eslint.config.mjs'

export default [
  ...nx.configs['flat/react'],
  ...baseConfig,
  reactJsxRules,
  reactVersionSettings,
  reactHooksRuleLevels,
  unusedVarsRule,
  reactBrowserStorageRule,
  {
    files: ['**/*.ts', '**/*.tsx', '**/*.js', '**/*.jsx'],
    // Override or add rules here
    rules: {},
  },
]
