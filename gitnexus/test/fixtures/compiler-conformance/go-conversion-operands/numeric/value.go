package numeric

type Byte uint8

func (b Byte) Value() int  { return int(b) }
func (*Byte) Pointer() int { return 1 }

type Octet byte

func (Octet) Code() int { return 7 }

type hidden int

func (hidden) Secret() int { return 1 }
