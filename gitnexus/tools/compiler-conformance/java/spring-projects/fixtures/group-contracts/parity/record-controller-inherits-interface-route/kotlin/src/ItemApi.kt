package com.example

import org.springframework.web.bind.annotation.GetMapping
import org.springframework.web.bind.annotation.RequestMapping

@RequestMapping("/v1")
interface ItemApi {
    @GetMapping("/items")
    fun list(): Any
}
