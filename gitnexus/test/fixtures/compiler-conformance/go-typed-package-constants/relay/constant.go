package relay

import "example.org/constants/model"

const Imported model.T = 3
const Taken = 1

type T int

func (T) M() int { return 11 }

const Published = model.C
