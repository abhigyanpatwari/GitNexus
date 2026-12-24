import { withRouter } from './wrappers';
function Card(): string {
  return 'with-router';
}
export default withRouter(Card);
