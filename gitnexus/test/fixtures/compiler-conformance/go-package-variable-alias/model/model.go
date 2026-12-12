package model

type Place struct{}

func (Place) Who() string { return "Place" }

var Address Place

type Other struct{}

func (Other) Who() string { return "Other" }
