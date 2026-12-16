package held

import "example.com/chain/auth"

type Session struct {
	User *auth.Principal
}
