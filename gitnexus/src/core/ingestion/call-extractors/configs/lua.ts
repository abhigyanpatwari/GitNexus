/**
 * Lua call extraction config for the shared `createCallExtractor()` factory.
 */

import { SupportedLanguages } from 'gitnexus-shared';
import type { CallExtractionConfig } from '../../call-types.js';
import {
  countLuaCallArgs,
  extractLuaMixedChain,
  leafFieldOrMethodName,
} from '../../languages/lua/ast-utils.js';

export const luaCallConfig: CallExtractionConfig = {
  language: SupportedLanguages.Lua,
  extractLanguageCallSite(callNode) {
    if (callNode.type !== 'function_call') return null;
    const target = callNode.childForFieldName('name');
    const argCount = countLuaCallArgs(callNode.childForFieldName('arguments'));
    if (target?.type === 'identifier') {
      return { calledName: target.text, callForm: 'free', argCount };
    }
    if (target?.type === 'dot_index_expression' || target?.type === 'method_index_expression') {
      const calledName = leafFieldOrMethodName(target);
      const recv = target.childForFieldName('table');
      const chain = recv ? extractLuaMixedChain(recv) : undefined;
      return calledName
        ? {
            calledName,
            callForm: 'member',
            receiverName: chain?.base ?? (recv?.type === 'identifier' ? recv.text : undefined),
            receiverMixedChain: chain?.steps,
            argCount,
          }
        : null;
    }
    return null;
  },
};
