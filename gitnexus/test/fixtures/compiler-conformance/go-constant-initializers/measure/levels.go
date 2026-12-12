package measure

type Level int8

func (Level) Mark() int { return 1 }

const (
	Negative, Positive = Level(-1), Level(+1)
	// These names repeat the preceding pair of signed conversions.
	RepeatedNegative, RepeatedPositive
	_, WithBlank = Positive, Negative
)

// The space and comment exercise legal trivia between a unary sign and its operand.
const Spaced = Level(- 2)
const Commented = Level(+ /* explicit sign */ 4)
const Alias = WithBlank
const Colliding Level = 3

var Current Level

type Box[T any] struct{ Item T }

func (Box[T]) Count() int { return 1 }

const small Level = 0

const Pick = 1
