import Plain from './plain';
import Parenthesized from './parenthesized';
import Asserted from './asserted';
import Satisfied from './satisfied';
import NonNull from './non-null';
import Escaped from './escaped';
import Nested from './nested';
import WithRouter from './with-router';
import ConstAlias from './const-alias';
import ConstDefault from './const-default';
import SpecifierDefault from './specifier-default';
import Rendered from './renderer';

export function App() {
  return [
    <Plain />,
    <Parenthesized />,
    <Asserted />,
    <Satisfied />,
    <NonNull />,
    <Escaped />,
    <Nested />,
    <WithRouter />,
    <ConstAlias />,
    <ConstDefault />,
    <SpecifierDefault />,
    <Rendered />,
  ];
}
