package com.example

import org.springframework.web.bind.annotation.GetMapping
import org.springframework.web.bind.annotation.RequestMapping
import org.springframework.web.bind.annotation.RestController

@RestController
@RequestMapping("/e")
enum class Handlers {
    ONE;

    @GetMapping("/enum")
    fun enumRoute(): String = ""
}
