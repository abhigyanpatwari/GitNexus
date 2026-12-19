package rejected

import "example.com/selectors/foreign"

type Visible struct{ foreign.Base }

type Local[foreign any] struct{ foreign.Base }
