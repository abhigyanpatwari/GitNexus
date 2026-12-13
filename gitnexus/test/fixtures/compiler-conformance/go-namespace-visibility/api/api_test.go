package api_test

import "example.com/nsvis/api"

func TestExtUpper() int { return api.Target() }

func TestExtLower() int { return api.target() }
