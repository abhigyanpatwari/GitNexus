/**
 * Lua inline table-constructor field extractor.
 *
 * Hand-written `extends BaseFieldExtractor` so `table_constructor` is never
 * added to shared `CLASS_CONTAINER_TYPES`. Merges leading `---@type` and
 * owning-class `---@field` LuaLS metadata onto inline fields.
 */

import { SupportedLanguages } from 'gitnexus-shared';
import { BaseFieldExtractor } from '../field-extractor.js';
import type {
  ExtractedFields,
  FieldExtractorContext,
  FieldInfo,
  FieldVisibility,
} from '../field-types.js';
import type { SyntaxNode } from '../utils/ast-helpers.js';
import { parseLeadingLuaLsAnnotations } from '../languages/lua/luals.js';
import { getOwnerForTableConstructor } from '../languages/lua/table-owners.js';

function inferLuaLiteralType(valueNode: SyntaxNode | null): string | null {
  if (!valueNode) return null;
  switch (valueNode.type) {
    case 'number':
      return 'number';
    case 'string':
      return 'string';
    case 'true':
    case 'false':
      return 'boolean';
    case 'table_constructor':
      return 'table';
    default:
      return null;
  }
}

export class LuaFieldExtractor extends BaseFieldExtractor {
  language = SupportedLanguages.Lua;

  isTypeDeclaration(node: SyntaxNode): boolean {
    return node.type === 'table_constructor';
  }

  protected extractVisibility(): FieldVisibility {
    return 'public';
  }

  extract(tableNode: SyntaxNode, ctx: FieldExtractorContext): ExtractedFields | null {
    const owner = getOwnerForTableConstructor(tableNode);
    if (!owner) return null;

    const fields: FieldInfo[] = [];
    for (const child of tableNode.namedChildren) {
      if (child.type !== 'field') continue;
      const nameNode = child.childForFieldName('name');
      const valueNode = child.childForFieldName('value');
      if (nameNode?.type !== 'identifier') continue;
      if (valueNode?.type === 'function_definition') continue;

      const fieldName = nameNode.text;
      const mergedFieldTag = owner.inlineLuaLsFields.get(fieldName);
      const inlineTypeTag = parseLeadingLuaLsAnnotations(child).types[0]?.rawTypes[0];
      const rawType = mergedFieldTag?.rawType ?? inlineTypeTag;
      const inferred = rawType
        ? rawType.replace(/\?+$/, '').trim()
        : inferLuaLiteralType(valueNode);

      fields.push({
        name: fieldName,
        type: inferred,
        ...(rawType ? { rawDeclaredType: rawType } : {}),
        visibility: mergedFieldTag?.visibility ?? 'public',
        isStatic: false,
        isReadonly: false,
        sourceFile: ctx.filePath,
        line: child.startPosition.row + 1,
        column: child.startPosition.column,
      });
    }

    return fields.length > 0 ? { ownerFqn: owner.qualifiedName, fields, nestedTypes: [] } : null;
  }
}
