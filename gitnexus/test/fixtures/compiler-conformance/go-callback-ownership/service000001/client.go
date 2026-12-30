package sdk

type Client struct{ ID int }

func Step(value int) int { return value + 1 }
func (c *Client) Run() int { return Apply(Step, c.ID) }
