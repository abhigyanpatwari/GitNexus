<?php

class Request
{
    /** @return Request */
    public function step()
    {
        observe();
        return $this;
    }

    /** @return Payload */
    public function build()
    {
        observe();
        return new Payload();
    }

    public function send()
    {
        observe();
    }
}

class Retry extends Request
{
    public function step()
    {
        observe();
        return $this;
    }

    public function build()
    {
        observe();
        return parent::build();
    }

    public function send()
    {
        observe();
    }

    public function compare()
    {
        observe();
        self::send();
        parent::send();
    }
}

class Refresh extends Request
{
    public function step()
    {
        observe();
        return new Refresh();
    }

    public function send()
    {
        observe();
    }
}

class Payload
{
    public function send()
    {
        observe();
    }
}

class Stop extends Request
{
    public function step()
    {
        observe();
        return 7;
    }
}

function exercise(Retry $retry, Refresh $refresh)
{
    $retry->compare();
    $retry->step()->send();
    $retry->build()->send();
    $refresh->step()->send();
}

function invalid(Stop $stop)
{
    $stop->step()->send();
}
